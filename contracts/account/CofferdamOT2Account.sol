// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {TransientSlot} from "@openzeppelin/contracts/utils/TransientSlot.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IAccount, IAccountExecute, IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/ERC4337Utils.sol";
import {SlotDerivation} from "@openzeppelin/contracts/utils/SlotDerivation.sol";

interface IOT2Factory {
    function getAddress(address signer) external view returns (address);
    function createAccount(address signer) external returns (address);
}

interface IOT2EntryPointCurrent {
    function getCurrentUserOpHash() external view returns (bytes32);
}

interface IOT2Announcer {
    function announce(uint256 schemeId, address stealthAddress, bytes calldata ephemeralPubKey, bytes calldata metadata) external;
}

/// @notice Candidate immutable OT2 clone. Preserves OT1's fixed signer,
///         delegate and ordinary execution; payment mode uses one v0.9 op.
contract CofferdamOT2Account is EIP712, IAccount, IAccountExecute {
    using SafeERC20 for IERC20;
    using TransientSlot for *;
    using SlotDerivation for bytes32;

    bytes32 private constant ACTIVE_PAYMENT_SLOT = keccak256("cofferdam.ot2.active.payment");
    // Namespace root for per-UserOpHash transient consumption flags: a peer
    // cannot contribute twice to the same UserOp hash within a transaction,
    // while distinct UserOps in the same bundle do not overwrite each other.
    bytes32 private constant CONSUMED_PAYMENT_SLOT = keccak256("cofferdam.ot2.consumed.payment");
    bytes32 private constant CONTRIBUTION_TYPEHASH =
        keccak256("Contribution(bytes32 userOpHash,address lead,address token,address recipient,uint256 amount)");

    struct Peer {
        address signer;
        uint256 amount;
    }

    error InvalidPayment();
    error InvalidPaymentSignature();
    error InvalidPaymentContext();
    error InexactTransfer();

    /// @notice ERC-4337 EntryPoint (v0.9 on Base).
    IEntryPoint public immutable ENTRY_POINT;
    /// @notice The factory allowed to call `initialize` on fresh clones.
    address public immutable FACTORY;
    IERC20 public immutable TOKEN;
    IOT2Announcer public immutable ANNOUNCER;

    /// @notice ERC-4337 validation failure sentinel.
    uint256 public constant SIG_VALIDATION_FAILED = 1;
    /// @notice ERC-1271 magic value.
    bytes4 public constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    /// @notice Maximum number of 4-byte selectors packed into one `bytes32` slot.
    uint8 public constant MAX_DELEGATE_SELECTORS = 8;
    uint256 public constant MAX_PEERS = 32;
    uint256 public constant STEALTH_SCHEME_ID = 1;
    /// @notice EntryPoint v0.9 47-bit timestamp ceiling (bit 47 is BLOCK_RANGE_FLAG).
    uint48 public constant MAX_VALID_TIMESTAMP = ERC4337Utils.BLOCK_RANGE_MASK;

    /// @notice Signature kind prefix: primary secp256k1 stealth signer.
    uint8 public constant SIG_KIND_SIGNER = 0x00;
    /// @notice Signature kind prefix: single-target P-256 escrow delegate (decision 0063).
    uint8 public constant SIG_KIND_DELEGATE = 0x01;
    uint8 public constant SIG_KIND_PAYMENT = 0x02;

    /// @notice Single-slot expiring delegate for one escrow contract (decision 0063).
    struct EscrowDelegate {
        bytes32 qx;
        bytes32 qy;
        bytes32 selectors;
        address target;
        uint48 expiry;
        uint8 selectorCount;
    }

    address private _signer;
    EscrowDelegate private _delegate;

    event Initialized(address indexed signer);
    event DelegateSet(address indexed target, uint48 expiry, bytes32 qx, bytes32 qy, bytes4[] selectors);
    event DelegateRevoked();

    error ZeroAddress();
    error NotFactory();
    error NotEntryPoint();
    error NotEntryPointOrSelf();
    error AlreadyInitialized();
    error NotInitialized();
    error InvalidSignatureKind();
    error NoActiveDelegate();
    error InvalidDelegateKey();
    error InvalidDelegateTarget();
    error InvalidDelegateExpiry();
    error InvalidDelegateSelectors();
    error DelegateCallNotPermitted();
    error LengthMismatch();
    error DepositFailed();
    error CallFailed(bytes reason);

    modifier onlyEntryPoint() {
        if (msg.sender != address(ENTRY_POINT)) revert NotEntryPoint();
        _;
    }

    modifier onlyEntryPointOrSelf() {
        if (msg.sender != address(ENTRY_POINT) && msg.sender != address(this)) revert NotEntryPointOrSelf();
        _;
    }

    /// @param entryPoint  The ERC-4337 EntryPoint this implementation serves.
    /// @dev   Deployed by `CofferdamOT2AccountFactory` so `FACTORY = msg.sender`.
    ///        Locks `_signer` on the implementation contract itself so it can
    ///        never be initialized or operated directly.
    constructor(IEntryPoint entryPoint, IERC20 token, IOT2Announcer announcer) EIP712("Cofferdam Contribution", "1") {
        if (address(entryPoint) == address(0) || address(token) == address(0) || address(announcer) == address(0)) revert ZeroAddress();
        ENTRY_POINT = entryPoint;
        FACTORY = msg.sender;
        TOKEN = token;
        ANNOUNCER = announcer;
        _signer = address(0x000000000000000000000000000000000000dEaD);
    }

    /// @notice Bind this clone permanently to its stealth signer. Called once
    ///         by `FACTORY` immediately after `Clones.cloneDeterministic`.
    function initialize(address signer_) external {
        if (msg.sender != FACTORY) revert NotFactory();
        if (_signer != address(0)) revert AlreadyInitialized();
        if (signer_ == address(0)) revert ZeroAddress();
        _signer = signer_;
        emit Initialized(signer_);
    }

    // ── Views ─────────────────────────────────────────────────────────────────

    /// @notice The one fixed stealth signer of this account.
    function signer() external view returns (address) {
        return _signer;
    }

    /// @notice The currently installed escrow delegate (zeroed when unset).
    function delegate() external view returns (EscrowDelegate memory) {
        return _delegate;
    }

    /// @notice The unpacked list of function selectors permitted for the active delegate.
    function delegateSelectors() external view returns (bytes4[] memory out) {
        EscrowDelegate memory d = _delegate;
        out = new bytes4[](d.selectorCount);
        for (uint256 i = 0; i < d.selectorCount; i++) {
            out[i] = bytes4(d.selectors << (i * 32));
        }
    }

    // ── ERC-4337 validation ───────────────────────────────────────────────────

    /// @notice Validate a UserOperation for the generation's v0.9 EntryPoint.
    /// @dev    Signature format:
    ///           - `0x00 || 65-byte ECDSA sig`: primary stealth signer, unrestricted
    ///             (except `executeUserOp`, which is reserved for mode `0x02`).
    ///           - `0x01 || 32-byte r || 32-byte s`: active P-256 escrow delegate,
    ///             restricted to `execute`/`executeBatch` calls on `d.target`
    ///             with `value == 0` and an allowlisted selector; must be
    ///             sponsored (`userOp.paymasterAndData.length >= 20` with a
    ///             nonzero paymaster address and `missingAccountFunds == 0`;
    ///             otherwise reverts `DelegateCallNotPermitted` before any
    ///             delegate load, signature check or payment); returns
    ///             `validUntil = d.expiry` so the EntryPoint enforces expiry.
    ///             Because ERC-4337 `handleOps` validates every op in a bundle
    ///             before executing any of them, revoking or replacing a delegate
    ///             does not cancel a delegate op already validated in the same
    ///             bundle.
    ///           - `0x02 || 65-byte lead ECDSA sig || (65-byte peer EIP-712 sig)*`:
    ///             multi-source payment via `executeUserOp`. Validation checks
    ///             the lead signature, `validUntil` bounds, `peers.length <= MAX_PEERS`,
    ///             and `signature.length == 66 + 65 * peers.length` using own
    ///             storage only and without unbounded calldata copies; it does
    ///             not verify peer signatures or peer balances. A well-formed
    ///             operation with a wrong peer signature therefore still passes
    ///             validation and fails during execution (`_settle` / `contribute`),
    ///             consuming the lead nonce and charging the sponsor; the relayer
    ///             must simulate before submitting.
    function validateUserOp(
        PackedUserOperation calldata userOp,
        bytes32 userOpHash,
        uint256 missingAccountFunds
    ) external onlyEntryPoint returns (uint256 validationData) {
        address s = _signer;
        if (s == address(0)) revert NotInitialized();

        bytes calldata sig = userOp.signature;
        if (sig.length == 0) revert InvalidSignatureKind();

        uint8 kind = uint8(sig[0]);
        if (kind == SIG_KIND_SIGNER) {
            if (userOp.callData.length >= 4 && bytes4(userOp.callData[:4]) == this.executeUserOp.selector) {
                revert InvalidPayment();
            }
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(userOpHash, sig[1:]);
            validationData = (err == ECDSA.RecoverError.NoError && recovered == s) ? 0 : SIG_VALIDATION_FAILED;
        } else if (kind == SIG_KIND_PAYMENT) {
            if (
                userOp.callData.length < 356 ||
                bytes4(userOp.callData[:4]) != this.executeUserOp.selector ||
                sig.length < 66 ||
                (sig.length - 1) % 65 != 0
            ) revert InvalidPaymentSignature();
            bytes calldata args = userOp.callData[4:];
            uint256 validUntil = abi.decode(args[128:160], (uint256));
            if (validUntil <= 1 || validUntil > MAX_VALID_TIMESTAMP) revert InvalidPayment();
            uint256 peersOffset = abi.decode(args[160:192], (uint256));
            if (peersOffset < 256 || peersOffset > args.length - 32) revert InvalidPayment();
            uint256 peerCount = abi.decode(args[peersOffset:peersOffset + 32], (uint256));
            if (peerCount > MAX_PEERS || args.length - (peersOffset + 32) < peerCount * 64) revert InvalidPayment();
            if (sig.length != 66 + 65 * peerCount) revert InvalidPaymentSignature();
            uint48 maxTimestamp = uint48(validUntil - 1);
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(userOpHash, sig[1:66]);
            uint256 authorizer = (err == ECDSA.RecoverError.NoError && recovered == s) ? 0 : SIG_VALIDATION_FAILED;
            validationData = authorizer | (uint256(maxTimestamp) << 160);
        } else if (kind == SIG_KIND_DELEGATE) {
            if (
                userOp.paymasterAndData.length < 20 ||
                address(bytes20(userOp.paymasterAndData[:20])) == address(0) ||
                missingAccountFunds != 0
            ) revert DelegateCallNotPermitted();
            EscrowDelegate memory d = _delegate;
            if (d.target == address(0)) revert NoActiveDelegate();
            if (sig.length != 65) {
                validationData = SIG_VALIDATION_FAILED;
            } else {
                bytes32 r;
                bytes32 p256s;
                assembly {
                    r := calldataload(add(sig.offset, 1))
                    p256s := calldataload(add(sig.offset, 33))
                }
                if (!P256.verify(userOpHash, r, p256s, d.qx, d.qy)) {
                    validationData = SIG_VALIDATION_FAILED;
                } else {
                    _checkDelegateCall(d, userOp.callData);
                    // Packed validationData: aggregator = 0, validUntil = d.expiry, validAfter = 0.
                    validationData = uint256(d.expiry) << 160;
                }
            }
        } else {
            revert InvalidSignatureKind();
        }

        if (missingAccountFunds > 0) {
            (bool ok,) = payable(address(ENTRY_POINT)).call{value: missingAccountFunds}("");
            if (!ok) revert DepositFailed();
        }
    }

    // ── Execution ─────────────────────────────────────────────────────────────

    function activePaymentHash() external view returns (bytes32) {
        return ACTIVE_PAYMENT_SLOT.asBytes32().tload();
    }

    /// @notice EntryPoint v0.9 passes the complete signed operation and hash.
    ///         Only signature mode 0x02 may call this hook.
    function executeUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash) external onlyEntryPoint {
        if (userOp.sender != address(this) || userOp.signature.length < 66 ||
            uint8(userOp.signature[0]) != SIG_KIND_PAYMENT || userOp.callData.length < 4 ||
            bytes4(userOp.callData[:4]) != this.executeUserOp.selector) revert InvalidPayment();
        bytes32 liveHash = IOT2EntryPointCurrent(address(ENTRY_POINT)).getCurrentUserOpHash();
        if (liveHash == bytes32(0) || liveHash != userOpHash ||
            ERC4337Utils.hash(userOp, address(ENTRY_POINT)) != userOpHash) revert InvalidPaymentContext();
        _settle(userOp, userOpHash);
    }

    function _settle(PackedUserOperation calldata op, bytes32 hash) private {
        (
            address token,
            address recipient,
            uint256 total,
            uint256 leadAmount,
            uint48 validUntil,
            Peer[] memory peers,
            bytes memory ephemeralKey,
            bytes memory metadata
        ) = abi.decode(op.callData[4:], (address, address, uint256, uint256, uint48, Peer[], bytes, bytes));
        uint256 len = peers.length;
        if (token != address(TOKEN) || recipient == address(0) || recipient == address(this) ||
            leadAmount == 0 || total == 0 || validUntil <= block.timestamp || validUntil > MAX_VALID_TIMESTAMP ||
            len > MAX_PEERS || op.signature.length != 66 + 65 * len) revert InvalidPayment();
        bool announcePayment = ephemeralKey.length != 0 || metadata.length != 0;
        if (announcePayment) {
            if (ephemeralKey.length != 33 || (ephemeralKey[0] != 0x02 && ephemeralKey[0] != 0x03)) {
                revert InvalidPayment();
            }
            if (metadata.length != 1) {
                if (
                    metadata.length != 57 ||
                    keccak256(metadata) !=
                    keccak256(abi.encodePacked(metadata[0], IERC20.transfer.selector, address(TOKEN), total))
                ) revert InvalidPayment();
            }
        }
        uint256 sum = leadAmount;
        uint160 previousSigner;
        for (uint256 i; i < len; i++) {
            Peer memory p = peers[i];
            address peerAddress = IOT2Factory(FACTORY).getAddress(p.signer);
            if (uint160(p.signer) <= previousSigner || p.signer == _signer ||
                p.amount == 0 || recipient == peerAddress) revert InvalidPayment();
            previousSigner = uint160(p.signer);
            sum += p.amount;
        }
        if (sum != total || ACTIVE_PAYMENT_SLOT.asBytes32().tload() != bytes32(0)) revert InvalidPayment();

        uint256 recipientBefore = TOKEN.balanceOf(recipient);
        ACTIVE_PAYMENT_SLOT.asBytes32().tstore(hash);
        for (uint256 i; i < len; i++) {
            Peer memory p = peers[i];
            address peer = IOT2Factory(FACTORY).createAccount(p.signer);
            // The factory must deploy precisely the derived clone, not any
            // account selected by a caller.
            if (peer != IOT2Factory(FACTORY).getAddress(p.signer)) revert InvalidPayment();
            bytes memory peerSignature = op.signature[66 + i * 65:131 + i * 65];
            CofferdamOT2Account(payable(peer)).contribute(recipient, p.amount, peerSignature);
        }
        ACTIVE_PAYMENT_SLOT.asBytes32().tstore(bytes32(0));
        uint256 leadBefore = TOKEN.balanceOf(address(this));
        TOKEN.safeTransfer(recipient, leadAmount);
        if (leadBefore - TOKEN.balanceOf(address(this)) != leadAmount) revert InexactTransfer();
        if (TOKEN.balanceOf(recipient) - recipientBefore != total) revert InexactTransfer();
        if (announcePayment) ANNOUNCER.announce(STEALTH_SCHEME_ID, recipient, ephemeralKey, metadata);
    }

    /// @notice A peer can only pay the recipient named in the lead's live,
    ///         fully signed operation; this path cannot be used by a delegate.
    function contribute(address recipient, uint256 amount, bytes calldata signature) external {
        address lead = msg.sender;
        if (amount == 0 || recipient == address(0) || lead == address(this) ||
            lead.codehash != address(this).codehash) revert InvalidPaymentContext();
        address leadSigner = CofferdamOT2Account(payable(lead)).signer();
        if (leadSigner == address(0) || IOT2Factory(FACTORY).getAddress(leadSigner) != lead) revert InvalidPaymentContext();
        bytes32 hash = IOT2EntryPointCurrent(address(ENTRY_POINT)).getCurrentUserOpHash();
        TransientSlot.BooleanSlot consumed = CONSUMED_PAYMENT_SLOT.deriveMapping(hash).asBoolean();
        if (hash == bytes32(0) || CofferdamOT2Account(payable(lead)).activePaymentHash() != hash ||
            consumed.tload()) revert InvalidPaymentContext();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(
            CONTRIBUTION_TYPEHASH, hash, lead, address(TOKEN), recipient, amount
        )));
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError || recovered != _signer) revert InvalidPaymentSignature();
        consumed.tstore(true);
        uint256 beforeBalance = TOKEN.balanceOf(address(this));
        TOKEN.safeTransfer(recipient, amount);
        if (beforeBalance - TOKEN.balanceOf(address(this)) != amount) revert InexactTransfer();
    }

    /// @notice Execute a single call from this account.
    function execute(address target, uint256 value, bytes calldata data) external onlyEntryPoint {
        _call(target, value, data);
    }

    /// @notice Execute a batch of calls atomically from this account.
    function executeBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata data
    ) external onlyEntryPoint {
        uint256 len = targets.length;
        if (len != values.length || len != data.length) revert LengthMismatch();
        for (uint256 i = 0; i < len; i++) {
            _call(targets[i], values[i], data[i]);
        }
    }

    // ── Escrow delegate management (decision 0063) ────────────────────────────

    /// @notice Install or replace the single expiring escrow-delegate key.
    /// @dev    Callable only by the primary signer via EntryPoint (directly or
    ///         inside `executeBatch`, e.g., deploy + approve + fund + setDelegate
    ///         in one UserOp). A delegate can never call this because
    ///         `_checkDelegateCall` forbids calling `address(this)`.
    ///         Because ERC-4337 `handleOps` validates all operations in a bundle
    ///         before executing any of them, replacing a delegate does not cancel
    ///         an operation signed by the prior delegate that was already
    ///         validated in the same bundle; the replacement takes effect for
    ///         subsequent bundles only.
    function setDelegate(
        bytes32 qx,
        bytes32 qy,
        address target,
        uint48 expiry,
        bytes4[] calldata selectors
    ) external onlyEntryPointOrSelf {
        if (!P256.isValidPublicKey(qx, qy)) revert InvalidDelegateKey();
        if (target == address(0) || target == address(this)) revert InvalidDelegateTarget();
        if (expiry <= block.timestamp || expiry > MAX_VALID_TIMESTAMP) revert InvalidDelegateExpiry();
        uint256 count = selectors.length;
        if (count == 0 || count > MAX_DELEGATE_SELECTORS) revert InvalidDelegateSelectors();

        bytes32 packed;
        for (uint256 i = 0; i < count; i++) {
            bytes4 sel = selectors[i];
            if (sel == bytes4(0)) revert InvalidDelegateSelectors();
            packed |= bytes32(sel) >> (i * 32);
        }

        _delegate = EscrowDelegate({
            qx: qx,
            qy: qy,
            selectors: packed,
            target: target,
            expiry: expiry,
            selectorCount: uint8(count)
        });
        emit DelegateSet(target, expiry, qx, qy, selectors);
    }

    /// @notice Revoke the active escrow-delegate key immediately.
    /// @dev    Because ERC-4337 `handleOps` validates all operations in a bundle
    ///         before executing any of them, revoking a delegate does not cancel
    ///         a delegate operation already validated in the same bundle;
    ///         revocation takes effect for subsequent bundles only.
    function revokeDelegate() external onlyEntryPointOrSelf {
        delete _delegate;
        emit DelegateRevoked();
    }

    // ── ERC-1271 ──────────────────────────────────────────────────────────────

    /// @notice Verify a 65-byte ECDSA signature by the fixed stealth signer.
    ///         The escrow delegate never signs ERC-1271.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        address s = _signer;
        if (s == address(0)) return bytes4(0xffffffff);
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        return (err == ECDSA.RecoverError.NoError && recovered == s) ? ERC1271_MAGIC_VALUE : bytes4(0xffffffff);
    }

    // ── Internals ─────────────────────────────────────────────────────────────

    function _checkDelegateCall(EscrowDelegate memory d, bytes calldata callData) private pure {
        if (callData.length < 4) revert DelegateCallNotPermitted();
        bytes4 outer = bytes4(callData[:4]);

        if (outer == this.execute.selector) {
            (address target, uint256 value, bytes memory data) = abi.decode(callData[4:], (address, uint256, bytes));
            _checkSingleDelegateTarget(d, target, value, data);
            return;
        }
        if (outer == this.executeBatch.selector) {
            (address[] memory targets, uint256[] memory values, bytes[] memory data) =
                abi.decode(callData[4:], (address[], uint256[], bytes[]));
            uint256 len = targets.length;
            if (len == 0 || len != values.length || len != data.length) revert DelegateCallNotPermitted();
            for (uint256 i = 0; i < len; i++) {
                _checkSingleDelegateTarget(d, targets[i], values[i], data[i]);
            }
            return;
        }
        revert DelegateCallNotPermitted();
    }

    function _checkSingleDelegateTarget(
        EscrowDelegate memory d,
        address target,
        uint256 value,
        bytes memory data
    ) private pure {
        if (target != d.target || value != 0 || data.length < 4) revert DelegateCallNotPermitted();
        bytes4 sel;
        assembly {
            sel := mload(add(data, 0x20))
        }
        uint256 count = d.selectorCount;
        bytes32 packed = d.selectors;
        for (uint256 i = 0; i < count; i++) {
            if (bytes4(packed << (i * 32)) == sel) return;
        }
        revert DelegateCallNotPermitted();
    }

    function _call(address target, uint256 value, bytes calldata data) private {
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        if (!ok) revert CallFailed(ret);
    }

    receive() external payable {}
}
