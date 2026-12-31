// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IAccount, IAccountExecute, IPaymaster, PackedUserOperation} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/ERC4337Utils.sol";
import {TransientSlot} from "@openzeppelin/contracts/utils/TransientSlot.sol";

/// @notice Minimal EntryPoint v0.9 test harness for non-fork OT2 unit tests.
///         Installed at `0x433709009B8330FDa32311DF1C2AFA402eD8D009` via
///         `hardhat_setCode` inside a snapshot-restored test suite.
/// @dev    Intentional test-double limitations relative to canonical EntryPoint v0.9:
///           1. Reverts bubble and roll back the entire mock bundle: validation
///              reverts are not wrapped in `FailedOpWithRevert`, and execution-phase
///              reverts are not caught inside `innerHandleOp`; an execution revert
///              aborts the whole `handleOps` transaction (rolling back lead
///              `initCode` deployment, nonce increments, and earlier ops in the
///              bundle, which persist on canonical EntryPoint v0.9).
///           2. Custom operation hash: `getUserOpHash` computes
///              `keccak256(abi.encode(...))` instead of EntryPoint v0.9's EIP-712
///              `PackedUserOperation` hash.
///           3. No canonical gas metering or post-operation accounting: `handleOps`
///              uses a flat configurable `requiredPrefund` (default `0`) rather than
///              computing gas limits * gas price and omits `postOp` and post-op
///              refund accounting. When `requiredPrefund == 0`, `handleOps` passes
///              `maxCost = 1` wei to `validatePaymasterUserOp` and performs no
///              deposit debit or beneficiary payment (preserving lightweight unit
///              fixtures). When `requiredPrefund > 0`, unsponsored ops
///              (`paymaster == address(0)`) compute `missingAccountFunds` from
///              `balanceOf[op.sender]` and debit the account deposit; sponsored ops
///              pass `missingAccountFunds = 0`, debit `balanceOf[paymaster]`
///              (passing `requiredPrefund` as `maxCost`), and pay the collected
///              prefund to `beneficiary`.
///           4. Incomplete paymaster-data parsing: `handleOps` only checks
///              `op.paymasterAndData.length >= 20` to read the leading 20-byte
///              paymaster address and does not enforce canonical EntryPoint v0.9
///              packed paymaster-data parsing rules (such as the 52-byte minimum
///              header carrying verification and post-op gas limits).
///           5. Ignored paymaster validation data: `handleOps` discards both the
///              `context` and `validationData` returned by
///              `validatePaymasterUserOp`, so paymaster signature-failure flags and
///              validity time ranges are not enforced.
///           6. Unrestricted prefund setter: `setRequiredPrefund` has no access
///              control and may be called by any address during tests.
contract MockOT2EntryPoint {
    using TransientSlot for *;

    bytes32 private constant CURRENT_HASH_SLOT = keccak256("cofferdam.mock.ep.current.hash");

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(uint192 => uint256)) private _nonces;
    uint256 public requiredPrefund;

    error FailedOp(uint256 opIndex, string reason);

    function setRequiredPrefund(uint256 amount) external {
        requiredPrefund = amount;
    }

    receive() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function depositTo(address account) external payable {
        balanceOf[account] += msg.value;
    }

    function withdrawTo(address payable withdrawAddress, uint256 withdrawAmount) external {
        require(withdrawAmount <= balanceOf[msg.sender], "MockOT2EntryPoint: insufficient deposit");
        balanceOf[msg.sender] -= withdrawAmount;
        (bool ok, ) = withdrawAddress.call{value: withdrawAmount}("");
        require(ok, "MockOT2EntryPoint: withdraw failed");
    }

    function getNonce(address sender, uint192 key) external view returns (uint256) {
        return (uint256(key) << 64) | _nonces[sender][key];
    }

    function getUserOpHash(PackedUserOperation calldata userOp) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                userOp.sender,
                userOp.nonce,
                keccak256(userOp.initCode),
                keccak256(userOp.callData),
                userOp.accountGasLimits,
                userOp.preVerificationGas,
                userOp.gasFees,
                keccak256(userOp.paymasterAndData),
                address(this),
                block.chainid
            )
        );
    }

    function getCurrentUserOpHash() external view returns (bytes32) {
        return CURRENT_HASH_SLOT.asBytes32().tload();
    }

    function callValidateUserOp(
        address account,
        PackedUserOperation calldata userOp,
        bytes32 userOpHash,
        uint256 missingAccountFunds
    ) external returns (uint256) {
        return IAccount(account).validateUserOp(userOp, userOpHash, missingAccountFunds);
    }

    function callValidatePaymaster(
        address paymaster,
        PackedUserOperation calldata userOp,
        bytes32 userOpHash,
        uint256 maxCost
    ) external returns (bytes memory, uint256) {
        return IPaymaster(paymaster).validatePaymasterUserOp(userOp, userOpHash, maxCost);
    }

    function callAccount(address account, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = account.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }

    function handleOps(PackedUserOperation[] calldata ops, address payable beneficiary) external {
        uint256 len = ops.length;
        bytes32[] memory hashes = new bytes32[](len);
        uint256 prefund = requiredPrefund;
        uint256 collected;
        for (uint256 i; i < len; i++) {
            PackedUserOperation calldata op = ops[i];
            if (op.initCode.length >= 20 && op.sender.code.length == 0) {
                address factory = address(bytes20(op.initCode[0:20]));
                (bool deployed, bytes memory deployRet) = factory.call(op.initCode[20:]);
                if (!deployed) {
                    assembly ("memory-safe") {
                        revert(add(deployRet, 0x20), mload(deployRet))
                    }
                }
            }
            bytes32 opHash = getUserOpHash(op);
            hashes[i] = opHash;

            address paymaster = op.paymasterAndData.length >= 20
                ? address(bytes20(op.paymasterAndData[0:20]))
                : address(0);

            uint256 missingAccountFunds;
            if (paymaster == address(0) && prefund > 0) {
                uint256 deposit = balanceOf[op.sender];
                missingAccountFunds = prefund > deposit ? prefund - deposit : 0;
            }

            uint256 validationData = IAccount(op.sender).validateUserOp(op, opHash, missingAccountFunds);
            (address aggregator, bool outOfTimeRange) = ERC4337Utils.getValidationData(validationData);
            if (aggregator != address(0)) revert FailedOp(i, "AA24 signature error");
            if (outOfTimeRange) revert FailedOp(i, "AA22 expired or not due");

            if (paymaster == address(0)) {
                if (prefund > 0) {
                    if (balanceOf[op.sender] < prefund) revert FailedOp(i, "AA21 didn't pay prefund");
                    balanceOf[op.sender] -= prefund;
                    collected += prefund;
                }
            } else {
                uint256 maxCost = prefund > 0 ? prefund : 1;
                if (prefund > 0) {
                    if (balanceOf[paymaster] < prefund) revert FailedOp(i, "AA31 paymaster deposit too low");
                    balanceOf[paymaster] -= prefund;
                    collected += prefund;
                }
                IPaymaster(paymaster).validatePaymasterUserOp(op, opHash, maxCost);
            }

            uint192 key = uint192(op.nonce >> 64);
            require(_nonces[op.sender][key] == uint64(op.nonce), "AA25 invalid account nonce");
            _nonces[op.sender][key]++;
        }

        for (uint256 i; i < len; i++) {
            PackedUserOperation calldata op = ops[i];
            CURRENT_HASH_SLOT.asBytes32().tstore(hashes[i]);
            if (op.callData.length >= 4 && bytes4(op.callData[:4]) == IAccountExecute.executeUserOp.selector) {
                IAccountExecute(op.sender).executeUserOp(op, hashes[i]);
            } else {
                (bool ok, bytes memory ret) = op.sender.call(op.callData);
                if (!ok) {
                    assembly ("memory-safe") {
                        revert(add(ret, 0x20), mload(ret))
                    }
                }
            }
            CURRENT_HASH_SLOT.asBytes32().tstore(bytes32(0));
        }

        if (collected > 0 && beneficiary != address(0)) {
            (bool paid, ) = beneficiary.call{value: collected}("");
            require(paid, "MockOT2EntryPoint: beneficiary payment failed");
        }
    }
}

/// @notice Test ERC-20 that returns `false` on `transfer` for configured senders (or all senders).
contract MockOT2ReturnFalseToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public failSender;
    bool public returnFalseAll;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setReturnFalseAll(bool value) external {
        returnFalseAll = value;
    }

    function setFailSender(address sender, bool value) external {
        failSender[sender] = value;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (returnFalseAll || failSender[msg.sender]) return false;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Test ERC-20 whose `transfer` returns empty returndata (USDT-style void return).
///         Can also act as a silent no-op (`silentNoop = true`) to test `InexactTransfer`.
contract MockOT2VoidReturnToken {
    mapping(address => uint256) public balanceOf;
    bool public silentNoop;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setSilentNoop(bool value) external {
        silentNoop = value;
    }

    function transfer(address to, uint256 amount) external {
        if (silentNoop) return;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// @notice Test ERC-20 that debits an extra sender-side fee (`amount + 1`) for
///         configured senders while crediting `amount` to the recipient, isolating
///         sender balance-delta checks in `contribute` (peer) and `_settle` (lead).
contract MockOT2SenderFeeToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public feeSender;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setFeeSender(address sender, bool value) external {
        feeSender[sender] = value;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        uint256 debit = feeSender[msg.sender] ? amount + 1 : amount;
        balanceOf[msg.sender] -= debit;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Test ERC-20 that reverts with `TransferBlocked` when sender or recipient is blocked.
contract MockOT2BlockedToken {
    error TransferBlocked(address from, address to);

    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public blocked;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (blocked[msg.sender] || blocked[to]) revert TransferBlocked(msg.sender, to);
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Test factory stub with configurable ENTRY_POINT and CLONE_RUNTIME_CODE_HASH
///         for `CofferdamOT2Paymaster` constructor negative tests.
contract MockOT2BadFactory {
    address public immutable ENTRY_POINT;
    bytes32 public immutable CLONE_RUNTIME_CODE_HASH;

    constructor(address entryPoint_, bytes32 cloneRuntimeCodeHash_) {
        ENTRY_POINT = entryPoint_;
        CLONE_RUNTIME_CODE_HASH = cloneRuntimeCodeHash_;
    }
}
