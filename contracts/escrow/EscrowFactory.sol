// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {CofferdamSpotEscrow} from "./CofferdamSpotEscrow.sol";
import {CofferdamPayrollEscrow} from "./CofferdamPayrollEscrow.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title EscrowFactory — deploys Spot or Payroll escrows per use case
/// @notice Single entry point for creating escrows. Uses CREATE2 for
///         deterministic addresses so escrow addresses can be computed
///         before deployment.
///
/// Access control: the owner (deployer) can authorize callers (e.g.
/// Cofferdam backend, recruiter multisig) via `authorize`. Only authorized
/// callers can create escrows. For local dev the deployer is auto-authorized.
///
/// Currency (workspace decision 0100, question 7, ruled 2026-11-26): every
/// escrow names its token at creation, and the token is immutable in that
/// escrow. The factory creates escrows only in tokens on `allowedTokens`, which
/// only the owner (the Cofferdam Safe on mainnet) changes. Removing a token
/// stops new escrows in it; escrows already created keep working, since their
/// token is fixed in their code. Allowlisted tokens are plain ERC-20s with no
/// fee on transfer (the escrows refuse a short receipt at `fund`), today USDC
/// and BRS (pBRL on Base Sepolia).
contract EscrowFactory {
    address public owner;

    mapping(address => bool) public authorizedCallers;
    /// @notice Tokens new escrows may be created in.
    mapping(address => bool) public allowedTokens;

    event SpotEscrowCreated(
        address indexed escrow,
        address indexed funder,
        address indexed recruiter,
        address token,
        bytes32 workerNullifier,
        address witness
    );
    event PayrollEscrowCreated(
        address indexed escrow,
        address indexed funder,
        address indexed token,
        bytes32 workerRole,
        uint48 payPeriodEnd
    );
    event CallerAuthorized(address indexed caller, address indexed authorizedBy);
    event CallerRevoked(address indexed caller, address indexed revokedBy);
    /// @notice `decimals` is read from the token when it is allowed, so an
    ///         indexer can scale the amounts of every escrow created in it.
    event TokenAllowed(address indexed token, uint8 decimals, address indexed allowedBy);
    event TokenDisallowed(address indexed token, address indexed disallowedBy);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "Only owner");
        _;
    }

    modifier onlyAuthorized() {
        require(authorizedCallers[msg.sender], "Not authorized");
        _;
    }

    modifier onlyAllowedToken(address _token) {
        require(allowedTokens[_token], "Token not allowed");
        _;
    }

    /// @param _tokens The tokens allowed from the start (USDC first).
    constructor(address[] memory _tokens) {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
        authorizedCallers[msg.sender] = true;
        emit CallerAuthorized(msg.sender, msg.sender);
        for (uint256 i = 0; i < _tokens.length; i++) {
            _allowToken(_tokens[i]);
        }
    }

    /// @notice Owner adds a token new escrows may be created in.
    function allowToken(address _token) external onlyOwner {
        _allowToken(_token);
    }

    /// @notice Owner stops new escrows in a token. Existing escrows in it are
    ///         unaffected: their token is immutable.
    function disallowToken(address _token) external onlyOwner {
        require(allowedTokens[_token], "Token not allowed");
        allowedTokens[_token] = false;
        emit TokenDisallowed(_token, msg.sender);
    }

    function _allowToken(address _token) internal {
        require(_token.code.length > 0, "Token has no code");
        require(!allowedTokens[_token], "Token already allowed");
        // Reverts for an address that is no ERC-20 with metadata.
        uint8 decimals = IERC20Metadata(_token).decimals();
        allowedTokens[_token] = true;
        emit TokenAllowed(_token, decimals, msg.sender);
    }

    function authorize(address _caller) external onlyOwner {
        require(_caller != address(0), "Zero address");
        authorizedCallers[_caller] = true;
        emit CallerAuthorized(_caller, msg.sender);
    }

    function revoke(address _caller) external onlyOwner {
        authorizedCallers[_caller] = false;
        emit CallerRevoked(_caller, msg.sender);
    }

    function transferOwnership(address _newOwner) external onlyOwner {
        require(_newOwner != address(0), "Zero address");
        emit OwnershipTransferred(owner, _newOwner);
        owner = _newOwner;
    }

    // ── Spot Escrow ─────────────────────────────────────────────────────

    /// @notice Create a spot escrow with CREATE2 for deterministic address.
    /// @param _token The escrow's token; must be on `allowedTokens`.
    /// @param _policy Full escrow policy (funder, recruiter, witness, timeouts);
    ///        `amount` is in `_token`'s base units.
    /// @param _salt CREATE2 salt — allows pre-computing the address.
    function createSpotEscrow(
        address _token,
        CofferdamSpotEscrow.SpotEscrowPolicy memory _policy,
        bytes32 _salt
    ) external onlyAuthorized onlyAllowedToken(_token) returns (address) {
        address predicted = _predictSpot(_token, _policy, _salt);

        CofferdamSpotEscrow escrow = new CofferdamSpotEscrow{salt: _salt}(_token, _policy);
        require(address(escrow) == predicted, "Address mismatch");

        emit SpotEscrowCreated(
            address(escrow),
            _policy.funder,
            _policy.recruiter,
            _token,
            _policy.workerNullifier,
            _policy.witness
        );
        return address(escrow);
    }

    /// @notice Pre-compute the spot escrow address before deployment. The
    ///         token is part of the address; this read does not check the
    ///         allowlist, `createSpotEscrow` does.
    /// @param _token Same token that will be passed to createSpotEscrow.
    /// @param _policy Same policy that will be passed to createSpotEscrow.
    /// @param _salt Same salt that will be passed to createSpotEscrow.
    function predictSpotEscrowAddress(
        address _token,
        CofferdamSpotEscrow.SpotEscrowPolicy memory _policy,
        bytes32 _salt
    ) external view returns (address) {
        return _predictSpot(_token, _policy, _salt);
    }

    function _predictSpot(
        address _token,
        CofferdamSpotEscrow.SpotEscrowPolicy memory _policy,
        bytes32 _salt
    ) internal view returns (address) {
        bytes memory bytecode = abi.encodePacked(
            type(CofferdamSpotEscrow).creationCode,
            abi.encode(_token, _policy)
        );
        bytes32 hash = keccak256(abi.encodePacked(
            bytes1(0xff),
            address(this),
            _salt,
            keccak256(bytecode)
        ));
        return address(uint160(uint256(hash)));
    }

    // ── Payroll Escrow ──────────────────────────────────────────────────

    /// @param _token The escrow's token; must be on `allowedTokens`.
    function createPayrollEscrow(
        address _token,
        address _funder,
        bytes32 _companyOrgRoot,
        CofferdamPayrollEscrow.PayrollEscrowPolicy memory _policy,
        bytes32 _salt
    ) external onlyAuthorized onlyAllowedToken(_token) returns (address) {
        CofferdamPayrollEscrow escrow = new CofferdamPayrollEscrow{salt: _salt}(_token, _funder, _companyOrgRoot, _policy);
        emit PayrollEscrowCreated(address(escrow), _funder, _token, _policy.workerRole, _policy.payPeriodEnd);
        return address(escrow);
    }
}
