// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {CofferdamSpotEscrow} from "./CofferdamSpotEscrow.sol";
import {CofferdamPayrollEscrow} from "./CofferdamPayrollEscrow.sol";

/// @title EscrowFactory — deploys Spot or Payroll escrows per use case
/// @notice Single entry point for creating escrows. Uses CREATE2 for
///         deterministic addresses so escrow addresses can be computed
///         before deployment.
///
/// Access control: the owner (deployer) can authorize callers (e.g.
/// Cofferdam backend, recruiter multisig) via `authorize`. Only authorized
/// callers can create escrows. For local dev the deployer is auto-authorized.
contract EscrowFactory {
    address public immutable USDC;
    address public owner;

    mapping(address => bool) public authorizedCallers;

    event SpotEscrowCreated(
        address indexed escrow,
        address indexed funder,
        address indexed recruiter,
        bytes32 workerNullifier,
        address witness
    );
    event PayrollEscrowCreated(address indexed escrow, address indexed funder, bytes32 workerRole, uint48 payPeriodEnd);
    event CallerAuthorized(address indexed caller, address indexed authorizedBy);
    event CallerRevoked(address indexed caller, address indexed revokedBy);

    modifier onlyOwner() {
        require(msg.sender == owner, "Only owner");
        _;
    }

    modifier onlyAuthorized() {
        require(authorizedCallers[msg.sender], "Not authorized");
        _;
    }

    constructor(address _usdc) {
        USDC = _usdc;
        owner = msg.sender;
        authorizedCallers[msg.sender] = true;
        emit CallerAuthorized(msg.sender, msg.sender);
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
        owner = _newOwner;
    }

    // ── Spot Escrow ─────────────────────────────────────────────────────

    /// @notice Create a spot escrow with CREATE2 for deterministic address.
    /// @param _policy Full escrow policy (funder, recruiter, witness, timeouts).
    /// @param _salt CREATE2 salt — allows pre-computing the address.
    function createSpotEscrow(
        CofferdamSpotEscrow.SpotEscrowPolicy memory _policy,
        bytes32 _salt
    ) external onlyAuthorized returns (address) {
        bytes memory bytecode = abi.encodePacked(
            type(CofferdamSpotEscrow).creationCode,
            abi.encode(USDC, _policy)
        );
        bytes32 hash = keccak256(abi.encodePacked(
            bytes1(0xff),
            address(this),
            _salt,
            keccak256(bytecode)
        ));
        address predicted = address(uint160(uint256(hash)));

        CofferdamSpotEscrow escrow = new CofferdamSpotEscrow{salt: _salt}(USDC, _policy);
        require(address(escrow) == predicted, "Address mismatch");

        emit SpotEscrowCreated(
            address(escrow),
            _policy.funder,
            _policy.recruiter,
            _policy.workerNullifier,
            _policy.witness
        );
        return address(escrow);
    }

    /// @notice Pre-compute the spot escrow address before deployment.
    /// @param _policy Same policy that will be passed to createSpotEscrow.
    /// @param _salt Same salt that will be passed to createSpotEscrow.
    function predictSpotEscrowAddress(
        CofferdamSpotEscrow.SpotEscrowPolicy memory _policy,
        bytes32 _salt
    ) external view returns (address) {
        bytes memory bytecode = abi.encodePacked(
            type(CofferdamSpotEscrow).creationCode,
            abi.encode(USDC, _policy)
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

    function createPayrollEscrow(
        address _funder,
        bytes32 _companyOrgRoot,
        CofferdamPayrollEscrow.PayrollEscrowPolicy memory _policy,
        bytes32 _salt
    ) external onlyAuthorized returns (address) {
        CofferdamPayrollEscrow escrow = new CofferdamPayrollEscrow{salt: _salt}(USDC, _funder, _companyOrgRoot, _policy);
        emit PayrollEscrowCreated(address(escrow), _funder, _policy.workerRole, _policy.payPeriodEnd);
        return address(escrow);
    }
}
