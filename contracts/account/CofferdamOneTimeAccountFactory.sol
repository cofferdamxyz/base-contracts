// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IEntryPoint} from "../interfaces/IEntryPoint.sol";
import {CofferdamOneTimeAccount} from "./CofferdamOneTimeAccount.sol";

/// @title CofferdamOneTimeAccountFactory
/// @notice CREATE2 factory for counterfactual `CofferdamOneTimeAccount` clones
///         (workspace decisions 0059, 0083 rule 4, 0086 rule 5).
///
/// @dev    Every clone is a standard ERC-1167 minimal proxy pointing at the
///         immutable `IMPLEMENTATION`, deployed with
///         `salt = bytes32(uint256(uint160(signer)))` and atomically bound to
///         `signer` via `initialize(signer)`.
///
///         Counterfactual address formula (identical to `cofferdam-sdk`'s
///         `oneTimeAccountAddress(signer, factory)`):
///           address = CREATE2(address(this), bytes32(uint256(uint160(signer))), INIT_CODE_HASH)
///
///         `createAccount` is idempotent and reads no factory storage, so it is
///         safe to invoke inside ERC-4337 `initCode` validation and resilient
///         to front-running.
contract CofferdamOneTimeAccountFactory {
    /// @notice The ERC-4337 EntryPoint pinned into every account this factory deploys.
    IEntryPoint public immutable ENTRY_POINT;
    /// @notice The `CofferdamOneTimeAccount` implementation contract every clone delegates to.
    address public immutable IMPLEMENTATION;
    /// @notice `keccak256` of the ERC-1167 minimal-proxy creation bytecode for `IMPLEMENTATION`.
    ///         Matches `OneTimeAccountFactory.initCodeHash` in `cofferdam-sdk`.
    bytes32 public immutable INIT_CODE_HASH;
    /// @notice `keccak256` of the 45-byte ERC-1167 runtime bytecode every deployed clone has.
    ///         Passed directly to `CofferdamRelayPaymaster` with `maskOffsets = []`.
    bytes32 public immutable CLONE_RUNTIME_CODE_HASH;

    event OneTimeAccountDeployed(address indexed account, address indexed signer);

    error ZeroAddress();

    constructor(IEntryPoint entryPoint) {
        if (address(entryPoint) == address(0)) revert ZeroAddress();
        ENTRY_POINT = entryPoint;
        address impl = address(new CofferdamOneTimeAccount(entryPoint));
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
        CofferdamOneTimeAccount(payable(account)).initialize(signer);
        emit OneTimeAccountDeployed(account, signer);
    }
}
