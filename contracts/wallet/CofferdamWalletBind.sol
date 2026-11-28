// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title CofferdamWalletBind — SSO-proof linking of existing Cofferdam accounts
/// @notice Allows a worker who already has a Cofferdam account to bind it
///         to their enterprise identity. They prove ownership of their
///         company email via SSO login, and their existing wallet address
///         is mapped to the company's Merkle leaf instead of provisioning
///         a new account.
/// @dev P2 — not needed for P1 launch. SSO proof verification happens
///      off-chain (Ory Polis); this contract records the binding on-chain.
contract CofferdamWalletBind {
    // companyAnchor => workerWallet => bound
    mapping(bytes32 => mapping(address => bool)) public bindings;

    // companyAnchor => workerWallet => ssoProofHash
    mapping(bytes32 => mapping(address => bytes32)) public ssoProofs;

    event WalletBound(bytes32 indexed companyAnchor, address indexed workerWallet, bytes32 ssoProofHash, uint48 timestamp);
    event WalletUnbound(bytes32 indexed companyAnchor, address indexed workerWallet, uint48 timestamp);

    function bindWallet(
        bytes32 _companyAnchor,
        address _workerWallet,
        bytes32 _ssoProofHash
    ) external {
        // TODO: verify _ssoProofHash is a valid SSO proof signed by Cofferdam backend
        // TODO: verify _workerWallet is a deployed CofferdamAccount4337
        require(!bindings[_companyAnchor][_workerWallet], "Already bound");

        bindings[_companyAnchor][_workerWallet] = true;
        ssoProofs[_companyAnchor][_workerWallet] = _ssoProofHash;

        emit WalletBound(_companyAnchor, _workerWallet, _ssoProofHash, uint48(block.timestamp));
    }

    function unbindWallet(bytes32 _companyAnchor, address _workerWallet) external {
        // TODO: only company admin or the worker themselves
        require(bindings[_companyAnchor][_workerWallet], "Not bound");

        bindings[_companyAnchor][_workerWallet] = false;
        delete ssoProofs[_companyAnchor][_workerWallet];

        emit WalletUnbound(_companyAnchor, _workerWallet, uint48(block.timestamp));
    }

    function isBound(bytes32 _companyAnchor, address _workerWallet) external view returns (bool) {
        return bindings[_companyAnchor][_workerWallet];
    }
}
