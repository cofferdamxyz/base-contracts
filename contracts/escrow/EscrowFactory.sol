// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CofferdamSpotEscrow} from "./CofferdamSpotEscrow.sol";
import {CofferdamPayrollEscrow} from "./CofferdamPayrollEscrow.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title EscrowFactory — deploys Spot or Payroll escrows per use case
/// @notice Single entry point for creating escrows. Uses CREATE2 for
///         deterministic addresses so escrow addresses can be computed
///         before deployment.
///
/// Access control: the owner, named in the constructor (the company Safe on
/// mainnet, from the first block; workspace decision 0101), authorizes callers
/// (e.g. Cofferdam backend, recruiter multisig) via `authorize`. Only
/// authorized callers can create escrows. The deployer gets no role: the
/// constructor's `_initialCallers` are the only callers at deploy (a local
/// demo passes the deployer itself). Ownership moves in two steps: the owner
/// nominates (`transferOwnership`), the nominee accepts (`acceptOwnership`),
/// so a mistyped address never takes the factory.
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
    /// @notice The owner's nominee, who becomes the owner by `acceptOwnership`; zero when none.
    address public pendingOwner;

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
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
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

    /// @param _initialOwner The owner from the first block (the company Safe on mainnet); never zero.
    /// @param _initialCallers The callers authorized at deploy; the deployer only if listed.
    /// @param _tokens The tokens allowed from the start (USDC first).
    constructor(address _initialOwner, address[] memory _initialCallers, address[] memory _tokens) {
        require(_initialOwner != address(0), "Zero address");
        owner = _initialOwner;
        emit OwnershipTransferred(address(0), _initialOwner);
        for (uint256 i = 0; i < _initialCallers.length; i++) {
            require(_initialCallers[i] != address(0), "Zero address");
            authorizedCallers[_initialCallers[i]] = true;
            // Credited to the owner, never the deployer, who holds no role.
            emit CallerAuthorized(_initialCallers[i], _initialOwner);
        }
        for (uint256 i = 0; i < _tokens.length; i++) {
            _allowToken(_tokens[i], _initialOwner);
        }
    }

    /// @notice Owner adds a token new escrows may be created in.
    function allowToken(address _token) external onlyOwner {
        _allowToken(_token, msg.sender);
    }

    /// @notice Owner stops new escrows in a token. Existing escrows in it are
    ///         unaffected: their token is immutable.
    function disallowToken(address _token) external onlyOwner {
        require(allowedTokens[_token], "Token not allowed");
        allowedTokens[_token] = false;
        emit TokenDisallowed(_token, msg.sender);
    }

    /// @param _by Who the `TokenAllowed` event credits: the owner (the constructor's, or the caller of `allowToken`).
    function _allowToken(address _token, address _by) internal {
        require(_token.code.length > 0, "Token has no code");
        require(!allowedTokens[_token], "Token already allowed");
        // Reverts for an address that is no ERC-20 with metadata.
        uint8 decimals = IERC20Metadata(_token).decimals();
        allowedTokens[_token] = true;
        emit TokenAllowed(_token, decimals, _by);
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

    /// @notice First step of an ownership move: nominate `_newOwner`, who
    ///         accepts with `acceptOwnership`. Zero withdraws a nomination.
    function transferOwnership(address _newOwner) external onlyOwner {
        pendingOwner = _newOwner;
        emit OwnershipTransferStarted(owner, _newOwner);
    }

    /// @notice Second step: the nominee takes ownership.
    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "Not pending owner");
        address previous = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, msg.sender);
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
