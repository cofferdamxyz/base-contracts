// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title CofferdamCompanyRegistry — the registrar's record of verified companies
/// @notice One registration per verified domain: the company's anchor, its
///         domain hash and the wallet (the company's own Safe) that signs the
///         company's on-chain state. The owner is Cofferdam's registrar (the
///         Cofferdam Inc. Safe on mainnet, with a two-step transfer): it
///         registers a company after the DNS TXT check and may pause it.
///         Everything the company itself does on-chain is signed by its own
///         wallet (decision 0026); Cofferdam keys never act for a company.
///         The DNS proof hash is recorded in the event, not verified on-chain.
contract CofferdamCompanyRegistry {
    struct CompanyRegistration {
        bytes32 companyAnchor;   // keccak256("cofferdam-company-v1" || canonicalDomain)
        bytes32 domainHash;      // keccak256(canonicalDomain)
        address companyWallet;   // the company's own Safe; signs org-root and witness changes
        bool paused;             // registrar's emergency freeze
        uint256 registeredAt;
    }

    address public owner;
    address public pendingOwner;

    mapping(bytes32 => CompanyRegistration) public companies; // domainHash => registration
    mapping(bytes32 => bytes32) public anchorToDomain;         // companyAnchor => domainHash
    bytes32[] public domains;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event CompanyRegistered(
        bytes32 indexed companyAnchor,
        bytes32 indexed domainHash,
        address companyWallet,
        bytes32 dnsProofHash,
        uint256 timestamp
    );
    event CompanyPaused(bytes32 indexed domainHash, uint256 timestamp);
    event CompanyUnpaused(bytes32 indexed domainHash, uint256 timestamp);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _initialOwner) {
        if (_initialOwner == address(0)) revert ZeroAddress();
        owner = _initialOwner;
        emit OwnershipTransferred(address(0), _initialOwner);
    }

    // ── Ownership (two-step, as the other Cofferdam registries) ──────────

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

    // ── Registration ────────────────────────────────────────────────────
    // The IT admin proves control of `company.com` by publishing a TXT record:
    //   _cofferdam-verify.company.com  →  cofferdam-site-verification=<32 hex>
    // Cofferdam's off-chain verifier checks it; the registrar then records the
    // company together with the wallet the company will sign with.

    function registerCompany(
        bytes32 _canonicalDomainHash,
        bytes32 _companyAnchor,
        address _companyWallet,
        bytes32 _dnsProofHash
    ) external onlyOwner {
        require(_canonicalDomainHash != bytes32(0), "Invalid domainHash");
        require(_companyAnchor != bytes32(0), "Invalid companyAnchor");
        require(_companyWallet != address(0), "Invalid companyWallet");
        require(companies[_canonicalDomainHash].companyWallet == address(0), "Already registered");
        require(anchorToDomain[_companyAnchor] == bytes32(0), "Anchor already registered");

        companies[_canonicalDomainHash] = CompanyRegistration({
            companyAnchor: _companyAnchor,
            domainHash: _canonicalDomainHash,
            companyWallet: _companyWallet,
            paused: false,
            registeredAt: block.timestamp
        });
        anchorToDomain[_companyAnchor] = _canonicalDomainHash;
        domains.push(_canonicalDomainHash);

        emit CompanyRegistered(_companyAnchor, _canonicalDomainHash, _companyWallet, _dnsProofHash, block.timestamp);
    }

    // ── Emergency controls (registrar) ──────────────────────────────────

    function pauseCompany(bytes32 _canonicalDomainHash) external onlyOwner {
        require(companies[_canonicalDomainHash].companyWallet != address(0), "Not registered");
        companies[_canonicalDomainHash].paused = true;
        emit CompanyPaused(_canonicalDomainHash, block.timestamp);
    }

    function unpauseCompany(bytes32 _canonicalDomainHash) external onlyOwner {
        require(companies[_canonicalDomainHash].companyWallet != address(0), "Not registered");
        companies[_canonicalDomainHash].paused = false;
        emit CompanyUnpaused(_canonicalDomainHash, block.timestamp);
    }

    // ── Reads ───────────────────────────────────────────────────────────

    function isCompanyPaused(bytes32 _canonicalDomainHash) external view returns (bool) {
        return companies[_canonicalDomainHash].paused;
    }

    function getCompanyWallet(bytes32 _canonicalDomainHash) external view returns (address) {
        return companies[_canonicalDomainHash].companyWallet;
    }

    /// @notice The wallet that signs for `companyAnchor`, or zero when the
    ///         anchor is not registered. The corporate registry keys its
    ///         access control on this.
    function companyWalletOf(bytes32 _companyAnchor) external view returns (address) {
        bytes32 domainHash = anchorToDomain[_companyAnchor];
        if (domainHash == bytes32(0)) return address(0);
        return companies[domainHash].companyWallet;
    }

    function domainCount() external view returns (uint256) {
        return domains.length;
    }
}
