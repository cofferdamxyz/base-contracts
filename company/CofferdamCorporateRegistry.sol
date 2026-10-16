// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {CofferdamCompanyRegistry} from "./CofferdamCompanyRegistry.sol";

/// @title CofferdamCorporateRegistry — Merkle org tree root + witness delegation
/// @notice Each company has a single OrgRoot entry. The root reveals zero
///         org-chart structure (no headcount, no role distribution, no
///         supervisor chain). Leaves are stored off-chain; only the root is
///         on-chain. Root updates and witness delegation are signed by the
///         company's own wallet as `CofferdamCompanyRegistry` records it
///         (decision 0026); the owner (Cofferdam's registrar) can only pause,
///         which blocks root updates and nothing else.
contract CofferdamCorporateRegistry {
    struct OrgRoot {
        bytes32 root;          // Merkle root of org tree leaves
        uint32  generation;    // incremented on each update
        uint48  updatedAt;     // timestamp of last update
    }

    CofferdamCompanyRegistry public immutable COMPANY_REGISTRY;

    address public owner;
    address public pendingOwner;

    // companyAnchor => OrgRoot
    mapping(bytes32 => OrgRoot) public orgRoots;

    // companyAnchor => isPaused
    mapping(bytes32 => bool) public pausedCompanies;

    // companyAnchor => witness => isDelegated
    mapping(bytes32 => mapping(address => bool)) public delegatedWitnesses;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OrgRootUpdated(bytes32 indexed companyAnchor, bytes32 newRoot, uint32 generation, uint48 updatedAt);
    event CompanyPaused(bytes32 indexed companyAnchor, uint48 timestamp);
    event CompanyUnpaused(bytes32 indexed companyAnchor, uint48 timestamp);
    event WitnessDelegated(bytes32 indexed companyAnchor, address indexed witness);
    event WitnessRevoked(bytes32 indexed companyAnchor, address indexed witness);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    /// @notice The caller is not the registered wallet of `companyAnchor` (or the anchor is unregistered).
    error NotCompany(bytes32 companyAnchor);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev The company's own wallet, as the company registry records it.
    modifier onlyCompany(bytes32 _companyAnchor) {
        address wallet = COMPANY_REGISTRY.companyWalletOf(_companyAnchor);
        if (wallet == address(0) || msg.sender != wallet) revert NotCompany(_companyAnchor);
        _;
    }

    constructor(CofferdamCompanyRegistry _companyRegistry, address _initialOwner) {
        if (address(_companyRegistry) == address(0) || _initialOwner == address(0)) revert ZeroAddress();
        COMPANY_REGISTRY = _companyRegistry;
        owner = _initialOwner;
        emit OwnershipTransferred(address(0), _initialOwner);
    }

    // ── Ownership (two-step) ────────────────────────────────────────────

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address previous = owner;
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, owner);
    }

    // ── Org root management (the company) ───────────────────────────────

    function updateOrgRoot(bytes32 _companyAnchor, bytes32 _newRoot) external onlyCompany(_companyAnchor) {
        require(!pausedCompanies[_companyAnchor], "Company paused");
        OrgRoot storage root = orgRoots[_companyAnchor];
        root.root = _newRoot;
        root.generation++;
        root.updatedAt = uint48(block.timestamp);
        emit OrgRootUpdated(_companyAnchor, _newRoot, root.generation, root.updatedAt);
    }

    function getOrgRoot(bytes32 _companyAnchor) external view returns (bytes32 root, uint32 generation, uint48 updatedAt) {
        OrgRoot storage r = orgRoots[_companyAnchor];
        return (r.root, r.generation, r.updatedAt);
    }

    // ── Witness delegation (the company) ────────────────────────────────

    function delegateWitness(bytes32 _companyAnchor, address _witness) external onlyCompany(_companyAnchor) {
        require(_witness != address(0), "Invalid witness");
        delegatedWitnesses[_companyAnchor][_witness] = true;
        emit WitnessDelegated(_companyAnchor, _witness);
    }

    function revokeWitness(bytes32 _companyAnchor, address _witness) external onlyCompany(_companyAnchor) {
        delegatedWitnesses[_companyAnchor][_witness] = false;
        emit WitnessRevoked(_companyAnchor, _witness);
    }

    function isWitnessDelegated(bytes32 _companyAnchor, address _witness) external view returns (bool) {
        return delegatedWitnesses[_companyAnchor][_witness];
    }

    // ── Emergency controls (the registrar) ──────────────────────────────

    function pauseCompany(bytes32 _companyAnchor) external onlyOwner {
        pausedCompanies[_companyAnchor] = true;
        emit CompanyPaused(_companyAnchor, uint48(block.timestamp));
    }

    function unpauseCompany(bytes32 _companyAnchor) external onlyOwner {
        pausedCompanies[_companyAnchor] = false;
        emit CompanyUnpaused(_companyAnchor, uint48(block.timestamp));
    }

    function isCompanyPaused(bytes32 _companyAnchor) external view returns (bool) {
        return pausedCompanies[_companyAnchor];
    }
}
