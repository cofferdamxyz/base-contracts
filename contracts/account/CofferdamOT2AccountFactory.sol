// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IEntryPoint} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {CofferdamOT2Account, IOT2Announcer} from "./CofferdamOT2Account.sol";

/// @notice Candidate OT2 generation factory: a fresh implementation and
///         distinct clone address space from every deployed OT1 factory.
///
/// @dev    Every clone is a standard ERC-1167 minimal proxy pointing at the
///         immutable `IMPLEMENTATION`, deployed with
///         `salt = bytes32(uint256(uint160(signer)))` and atomically bound to
///         `signer` via `initialize(signer)`.
///
///         Counterfactual address formula (the SDK's per-generation
///         `oneTimeAccountAddress(signer, factory)`):
///           address = CREATE2(address(this), bytes32(uint256(uint160(signer))), INIT_CODE_HASH)
///
///         `createAccount` is idempotent and reads no factory storage, so it is
///         safe to invoke inside ERC-4337 `initCode` validation and resilient
///         to front-running.
contract CofferdamOT2AccountFactory {
    /// @notice The ERC-4337 EntryPoint pinned into every account this factory deploys.
    IEntryPoint public immutable ENTRY_POINT;
    /// @notice The `CofferdamOT2Account` implementation contract every clone delegates to.
    address public immutable IMPLEMENTATION;
    IERC20 public immutable TOKEN;
    IOT2Announcer public immutable ANNOUNCER;
    /// @notice `keccak256` of the ERC-1167 minimal-proxy creation bytecode for `IMPLEMENTATION`.
    ///         Matches `OneTimeAccountFactory.initCodeHash` in `cofferdam-sdk`.
    bytes32 public immutable INIT_CODE_HASH;
    /// @notice `keccak256` of the 45-byte ERC-1167 runtime bytecode every deployed clone has.
    ///         Pinned by the OZ-based OT2 paymaster with no runtime masking.
    bytes32 public immutable CLONE_RUNTIME_CODE_HASH;

    event OneTimeAccountDeployed(address indexed account, address indexed signer);

    error ZeroAddress();
    error InvalidGeneration();

    constructor(IEntryPoint entryPoint, IERC20 token, IOT2Announcer announcer) {
        if (address(entryPoint) == address(0) || address(token) == address(0) || address(announcer) == address(0)) revert ZeroAddress();
        if (address(entryPoint) != 0x433709009B8330FDa32311DF1C2AFA402eD8D009 ||
            address(entryPoint).code.length == 0 || address(token).code.length == 0 ||
            address(announcer).code.length == 0) revert InvalidGeneration();
        ENTRY_POINT = entryPoint;
        TOKEN = token;
        ANNOUNCER = announcer;
        address impl = address(new CofferdamOT2Account(entryPoint, token, announcer));
        IMPLEMENTATION = impl;
        INIT_CODE_HASH = keccak256(
            abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3")
        );
        CLONE_RUNTIME_CODE_HASH = keccak256(
            abi.encodePacked(hex"363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3")
        );
    }

    /// @notice Compute the counterfactual address of the one-time account for `signer`.
    function getAddress(address signer) public view returns (address) {
        if (signer == address(0)) revert ZeroAddress();
        return Clones.predictDeterministicAddress(IMPLEMENTATION, bytes32(uint256(uint160(signer))), address(this));
    }

    /// @notice Deploy the one-time account for `signer`. Idempotent: returns
    ///         the existing address if already deployed.
    function createAccount(address signer) external returns (address account) {
        if (signer == address(0)) revert ZeroAddress();
        bytes32 salt = bytes32(uint256(uint160(signer)));
        account = Clones.predictDeterministicAddress(IMPLEMENTATION, salt, address(this));
        if (account.code.length != 0) return account;
        account = Clones.cloneDeterministic(IMPLEMENTATION, salt);
        CofferdamOT2Account(payable(account)).initialize(signer);
        emit OneTimeAccountDeployed(account, signer);
    }
}
