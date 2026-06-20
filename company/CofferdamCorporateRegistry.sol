// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title CofferdamCorporateRegistry — Merkle org tree root + witness delegation
/// @notice Each company has a single OrgRoot entry. The root reveals zero
///         org-chart structure (no headcount, no role distribution, no
///         supervisor chain). Leaves are stored off-chain in R2; only the
///         root is on-chain. Provides pauseCompany for emergency freeze.
contract CofferdamCorporateRegistry {
    struct OrgRoot {
        bytes32 root;          // Merkle root of org tree leaves
        uint32  generation;    // incremented on each update
        uint48  updatedAt;     // timestamp of last update
    }

    // companyAnchor => OrgRoot
    mapping(bytes32 => OrgRoot) public orgRoots;

    // companyAnchor => isPaused
    mapping(bytes32 => bool) public pausedCompanies;

    // companyAnchor => witness => isDelegated
    mapping(bytes32 => mapping(address => bool)) public delegatedWitnesses;

    event OrgRootUpdated(bytes32 indexed companyAnchor, bytes32 newRoot, uint32 generation, uint48 updatedAt);
    event CompanyPaused(bytes32 indexed companyAnchor, uint48 timestamp);
    event CompanyUnpaused(bytes32 indexed companyAnchor, uint48 timestamp);
    event WitnessDelegated(bytes32 indexed companyAnchor, address indexed witness);
    event WitnessRevoked(bytes32 indexed companyAnchor, address indexed witness);

    // ── Org root management ─────────────────────────────────────────────
    function updateOrgRoot(bytes32 _companyAnchor, bytes32 _newRoot) external {
        // TODO: only company wallet or Cofferdam admin
        OrgRoot storage root = orgRoots[_companyAnchor];
        require(!pausedCompanies[_companyAnchor], "Company paused");
        root.root = _newRoot;
        root.generation++;
        root.updatedAt = uint48(block.timestamp);
        emit OrgRootUpdated(_companyAnchor, _newRoot, root.generation, root.updatedAt);
    }

    function getOrgRoot(bytes32 _companyAnchor) external view returns (bytes32 root, uint32 generation, uint48 updatedAt) {
        OrgRoot storage r = orgRoots[_companyAnchor];
        return (r.root, r.generation, r.updatedAt);
    }

    // ── Witness delegation ──────────────────────────────────────────────
    function delegateWitness(bytes32 _companyAnchor, address _witness) external {
        // TODO: only company wallet
        delegatedWitnesses[_companyAnchor][_witness] = true;
        emit WitnessDelegated(_companyAnchor, _witness);
    }

    function revokeWitness(bytes32 _companyAnchor, address _witness) external {
        // TODO: only company wallet
        delegatedWitnesses[_companyAnchor][_witness] = false;
        emit WitnessRevoked(_companyAnchor, _witness);
    }

    function isWitnessDelegated(bytes32 _companyAnchor, address _witness) external view returns (bool) {
        return delegatedWitnesses[_companyAnchor][_witness];
    }

    // ── Emergency controls ──────────────────────────────────────────────
    function pauseCompany(bytes32 _companyAnchor) external {
        // TODO: only Cofferdam admin
        pausedCompanies[_companyAnchor] = true;
        emit CompanyPaused(_companyAnchor, uint48(block.timestamp));
    }

    function unpauseCompany(bytes32 _companyAnchor) external {
        // TODO: only Cofferdam admin
        pausedCompanies[_companyAnchor] = false;
        emit CompanyUnpaused(_companyAnchor, uint48(block.timestamp));
    }

    function isCompanyPaused(bytes32 _companyAnchor) external view returns (bool) {
        return pausedCompanies[_companyAnchor];
    }
}
