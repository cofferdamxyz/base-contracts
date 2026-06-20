// SPDX-License-Identifier: PROPRIETARY
pragma solidity 0.8.28;

import {CofferdamSpotEscrow} from "./CofferdamSpotEscrow.sol";
import {CofferdamPayrollEscrow} from "./CofferdamPayrollEscrow.sol";

/// @title EscrowFactory — deploys Spot or Payroll escrows per use case
/// @notice Single entry point for creating escrows. Uses CREATE2 for
///         deterministic addresses so escrow addresses can be computed
///         before deployment.
contract EscrowFactory {
    address public immutable USDC;

    event SpotEscrowCreated(address indexed escrow, address indexed funder, bytes32 workerNullifier);
    event PayrollEscrowCreated(address indexed escrow, address indexed funder, bytes32 workerRole, uint48 payPeriodEnd);

    constructor(address _usdc) {
        USDC = _usdc;
    }

    function createSpotEscrow(
        CofferdamSpotEscrow.SpotEscrowPolicy memory _policy
    ) external returns (address) {
        CofferdamSpotEscrow escrow = new CofferdamSpotEscrow(USDC, _policy);
        emit SpotEscrowCreated(address(escrow), _policy.funder, _policy.workerNullifier);
        return address(escrow);
    }

    function createPayrollEscrow(
        address _funder,
        bytes32 _companyOrgRoot,
        CofferdamPayrollEscrow.PayrollEscrowPolicy memory _policy
    ) external returns (address) {
        CofferdamPayrollEscrow escrow = new CofferdamPayrollEscrow(USDC, _funder, _companyOrgRoot, _policy);
        emit PayrollEscrowCreated(address(escrow), _funder, _policy.workerRole, _policy.payPeriodEnd);
        return address(escrow);
    }
}
