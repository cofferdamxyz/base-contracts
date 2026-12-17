// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {IEntryPoint} from "../interfaces/IEntryPoint.sol";

/// @title CofferdamOneTimeAccount
/// @notice Minimal ERC-4337 (v0.9) + ERC-1271 one-time account for stealth
///         receive and escrow-scoped funding addresses (workspace decisions
///         0059, 0083 rule 4, 0086 rule 5, and 0063).
///
/// @dev    Deployed as an ERC-1167 minimal proxy by
///         `CofferdamOneTimeAccountFactory` with `salt = bytes32(uint256(uint160(signer)))`
///         and initialized atomically in `createAccount(signer)`. Because the
///         clone's initCode depends only on `IMPLEMENTATION`, every clone has
///         the same constant `INIT_CODE_HASH` and 45-byte runtime bytecode,
///         keeping `oneTimeAccountAddress(signer, factory)` unchanged across
///         the SDK, plane, and app, and letting `CofferdamRelayPaymaster`
///         sponsor these accounts with zero mask offsets.
///
///         Authority model (decision 0083 rule 4):
///           - One fixed secp256k1 signer derived from the recovery phrase
///             (`p = s_spend + h mod n`). Cannot be rotated or removed; no
///             recovery path other than the phrase; no authority modules.
///           - At most one expiring, single-target P-256 escrow-delegate key
///             (decision 0063), installed or revoked only by the signer (via
///             EntryPoint or inside an EntryPoint-authorized `executeBatch`).
///             The delegate may only call `execute` / `executeBatch` targeting
///             its single pinned `target` with `value == 0` and selectors from
///             its allowlist (1..8 selectors), and never signs ERC-1271.
///
///         SIGNATURE ENCODING for `validateUserOp`:
///           - `0x00 || ecdsaSig (65 bytes)` -> primary stealth signer
///           - `0x01 || p256_r (32 bytes) || p256_s (32 bytes)` -> escrow delegate
contract CofferdamOneTimeAccount {
    /// @notice ERC-4337 EntryPoint (v0.9 on Base).
    IEntryPoint public immutable ENTRY_POINT;
    /// @notice The factory allowed to call `initialize` on fresh clones.
    address public immutable FACTORY;

    /// @notice ERC-4337 validation failure sentinel.
    uint256 public constant SIG_VALIDATION_FAILED = 1;
    /// @notice ERC-1271 magic value.
    bytes4 public constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    /// @notice Maximum number of 4-byte selectors packed into one `bytes32` slot.
    uint8 public constant MAX_DELEGATE_SELECTORS = 8;

    /// @notice Signature kind prefix: primary secp256k1 stealth signer.
    uint8 public constant SIG_KIND_SIGNER = 0x00;
    /// @notice Signature kind prefix: single-target P-256 escrow delegate (decision 0063).
    uint8 public constant SIG_KIND_DELEGATE = 0x01;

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
    /// @dev   Deployed by `CofferdamOneTimeAccountFactory` so `FACTORY = msg.sender`.
    ///        Locks `_signer` on the implementation contract itself so it can
    ///        never be initialized or operated directly.
    constructor(IEntryPoint entryPoint) {
        if (address(entryPoint) == address(0)) revert ZeroAddress();
        ENTRY_POINT = entryPoint;
        FACTORY = msg.sender;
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

    /// @notice Validate a UserOperation for EntryPoint v0.9 (and v0.7).
    /// @dev    Signature format:
    ///           - `0x00 || 65-byte ECDSA sig`: primary stealth signer, unrestricted.
    ///           - `0x01 || 32-byte r || 32-byte s`: active P-256 escrow delegate,
    ///             restricted to `execute`/`executeBatch` calls on `d.target`
    ///             with `value == 0` and an allowlisted selector; returns
    ///             `validUntil = d.expiry` so the EntryPoint enforces expiry.
    function validateUserOp(
        IEntryPoint.PackedUserOperation calldata userOp,
        bytes32 userOpHash,
        uint256 missingAccountFunds
    ) external payable onlyEntryPoint returns (uint256 validationData) {
        address s = _signer;
        if (s == address(0)) revert NotInitialized();

        bytes calldata sig = userOp.signature;
        if (sig.length == 0) revert InvalidSignatureKind();

        uint8 kind = uint8(sig[0]);
        if (kind == SIG_KIND_SIGNER) {
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(userOpHash, sig[1:]);
            validationData = (err == ECDSA.RecoverError.NoError && recovered == s) ? 0 : SIG_VALIDATION_FAILED;
        } else if (kind == SIG_KIND_DELEGATE) {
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
    function setDelegate(
        bytes32 qx,
        bytes32 qy,
        address target,
        uint48 expiry,
        bytes4[] calldata selectors
    ) external onlyEntryPointOrSelf {
        if (!P256.isValidPublicKey(qx, qy)) revert InvalidDelegateKey();
        if (target == address(0) || target == address(this)) revert InvalidDelegateTarget();
        if (expiry == 0) revert InvalidDelegateExpiry();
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
