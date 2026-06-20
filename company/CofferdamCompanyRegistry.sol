// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

/// @title CofferdamCompanyRegistry — domain-proof company wallet deployment
/// @notice Deploys company wallets on Base gated by DNS/TXT domain ownership
///         proof. Uses CREATE2 for deterministic addresses. The company wallet
///         is institutional — not a passkey account. Managed via Merkle-rooted
///         org chart and role-bound sub-treasuries.
contract CofferdamCompanyRegistry {
    struct CompanyRegistration {
        bytes32 companyAnchor;   // keccak256("cofferdam-company-v1" || canonicalDomain)
        bytes32 domainHash;      // keccak256(canonicalDomain)
        address companyWallet;   // deployed wallet address
        bool paused;             // emergency freeze
        uint256 registeredAt;
    }

    mapping(bytes32 => CompanyRegistration) public companies; // domainHash => registration
    bytes32[] public domains;

    event CompanyRegistered(bytes32 indexed companyAnchor, bytes32 indexed domainHash, address companyWallet, uint256 timestamp);
    event CompanyPaused(bytes32 indexed domainHash, uint256 timestamp);
    event CompanyUnpaused(bytes32 indexed domainHash, uint256 timestamp);

    // ── Domain proof verification ───────────────────────────────────────
    // The IT admin proves control of `company.com` by publishing a TXT record:
    //   _cofferdam-verify.company.com  →  cofferdam-site-verification=<32 hex>
    // Cofferdam's off-chain verifier checks the TXT record and submits the
    // proof hash on-chain. This contract validates the proof hash signature.

    function registerCompany(
        bytes32 _canonicalDomainHash,
        bytes32 _companyAnchor,
        bytes32 _dnsProofHash
    ) external returns (address) {
        require(companies[_canonicalDomainHash].companyWallet == address(0), "Already registered");
        require(_companyAnchor != bytes32(0), "Invalid companyAnchor");

        // TODO: verify _dnsProofHash against off-chain resolver signature
        // For now, trust the caller (will be gated by Cofferdam backend signature)

        // TODO: deploy company wallet via CREATE2
        // address companyWallet = _deployCompanyWallet(_companyAnchor);
        address companyWallet = address(0); // placeholder

        companies[_canonicalDomainHash] = CompanyRegistration({
            companyAnchor: _companyAnchor,
            domainHash: _canonicalDomainHash,
            companyWallet: companyWallet,
            paused: false,
            registeredAt: block.timestamp
        });
        domains.push(_canonicalDomainHash);

        emit CompanyRegistered(_companyAnchor, _canonicalDomainHash, companyWallet, block.timestamp);
        return companyWallet;
    }

    function pauseCompany(bytes32 _canonicalDomainHash) external {
        // TODO: only Cofferdam admin or company it_admin
        companies[_canonicalDomainHash].paused = true;
        emit CompanyPaused(_canonicalDomainHash, block.timestamp);
    }

    function unpauseCompany(bytes32 _canonicalDomainHash) external {
        // TODO: only Cofferdam admin
        companies[_canonicalDomainHash].paused = false;
        emit CompanyUnpaused(_canonicalDomainHash, block.timestamp);
    }

    function isCompanyPaused(bytes32 _canonicalDomainHash) external view returns (bool) {
        return companies[_canonicalDomainHash].paused;
    }

    function getCompanyWallet(bytes32 _canonicalDomainHash) external view returns (address) {
        return companies[_canonicalDomainHash].companyWallet;
    }

    function domainCount() external view returns (uint256) {
        return domains.length;
    }
}
