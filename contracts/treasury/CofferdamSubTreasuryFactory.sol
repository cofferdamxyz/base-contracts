// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title CofferdamSubTreasuryFactory — role-bound sub-treasuries (P2)
/// @notice Creates role-bound sub-treasury wallets for finance officers,
///         managers, and AI agents. Each sub-treasury has spending caps
///         and role-based permissions.
/// @dev P2 — Base Spend Permissions may replace this entirely. Build only
///      if Spend Permissions are insufficient for the use case.
contract CofferdamSubTreasuryFactory {
    struct SubTreasuryConfig {
        bytes32 companyAnchor;  // parent company
        address spender;        // finance officer / manager / agent
        uint256 allowance;      // USDC cap per period
        uint32  periodSeconds;  // e.g. 30 days = 2592000
        bytes32 role;           // Merkle leaf role hash
    }

    mapping(address => SubTreasuryConfig) public subTreasuries;

    event SubTreasuryCreated(address indexed subTreasury, bytes32 indexed companyAnchor, address spender, uint256 allowance);

    function createSubTreasury(SubTreasuryConfig memory _config) external returns (address) {
        // TODO: deploy sub-treasury wallet with spending cap
        // TODO: only company wallet can call this
        address subTreasury = address(0); // placeholder
        subTreasuries[subTreasury] = _config;
        emit SubTreasuryCreated(subTreasury, _config.companyAnchor, _config.spender, _config.allowance);
        return subTreasury;
    }
}
