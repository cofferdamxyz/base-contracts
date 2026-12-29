// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IAccount, IAccountExecute, IPaymaster, PackedUserOperation} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/ERC4337Utils.sol";
import {TransientSlot} from "@openzeppelin/contracts/utils/TransientSlot.sol";

/// @notice Minimal EntryPoint v0.9 test harness for non-fork OT2 unit tests.
///         Installed at `0x433709009B8330FDa32311DF1C2AFA402eD8D009` via
///         `hardhat_setCode` inside a snapshot-restored test suite.
contract MockOT2EntryPoint {
    using TransientSlot for *;

    bytes32 private constant CURRENT_HASH_SLOT = keccak256("cofferdam.mock.ep.current.hash");

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(uint192 => uint256)) private _nonces;

    error FailedOp(uint256 opIndex, string reason);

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

    function handleOps(PackedUserOperation[] calldata ops, address payable) external {
        uint256 len = ops.length;
        bytes32[] memory hashes = new bytes32[](len);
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

            uint256 validationData = IAccount(op.sender).validateUserOp(op, opHash, 0);
            (address aggregator, bool outOfTimeRange) = ERC4337Utils.getValidationData(validationData);
            if (aggregator != address(0)) revert FailedOp(i, "AA24 signature error");
            if (outOfTimeRange) revert FailedOp(i, "AA22 expired or not due");

            if (op.paymasterAndData.length >= 20) {
                address paymaster = address(bytes20(op.paymasterAndData[0:20]));
                IPaymaster(paymaster).validatePaymasterUserOp(op, opHash, 1);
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
    }
}
