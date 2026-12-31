// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Paymaster} from "@openzeppelin/contracts/account/paymaster/Paymaster.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/ERC4337Utils.sol";
import {PackedUserOperation} from "@openzeppelin/contracts/interfaces/IERC4337.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {CofferdamOT2Account} from "./CofferdamOT2Account.sol";
import {CofferdamOT2AccountFactory} from "./CofferdamOT2AccountFactory.sol";

/// @notice Candidate OT2 sponsor. OpenZeppelin supplies ERC-4337 validation,
///         the v0.9 EntryPoint restriction and deposit/withdrawal primitives;
///         only Cofferdam's relay and generation policy is implemented here.
/// @dev    Private relay only: tx.origin reads are incompatible with ERC-7562
///         public bundlers. No staking API or postOp context is exposed.
contract CofferdamOT2Paymaster is Paymaster, Ownable2Step {
    uint256 public constant MAX_COST_CEILING = 0.01 ether;
    uint256 public constant PAYMASTER_DATA_LENGTH = 52;
    CofferdamOT2AccountFactory public immutable FACTORY;
    bytes32 public immutable CLONE_RUNTIME_CODE_HASH;

    address public relayer;
    uint256 public maxCostPerOp;
    bool public paused;

    event RelayerChanged(address indexed previousRelayer, address indexed newRelayer);
    event MaxCostPerOpChanged(uint256 previousMaxCost, uint256 newMaxCost);
    event PausedSet(bool paused);

    error InvalidFactory();
    error InvalidRelayer();
    error ZeroMaxCost();
    error CostCeilingExceeded(uint256 cap);
    error ZeroAddress();
    error SponsorshipPaused();
    error NotRelayer(address origin);
    error MaxCostExceeded(uint256 maxCost, uint256 cap);
    error NotOT2Account(address sender);
    error InvalidPaymasterData();
    error RenounceDisabled();

    constructor(CofferdamOT2AccountFactory factory, address owner_, address relayer_, uint256 cap) Ownable(owner_) {
        if (address(factory).code.length == 0 ||
            address(factory.ENTRY_POINT()) != address(entryPoint()) ||
            factory.CLONE_RUNTIME_CODE_HASH() == bytes32(0)) revert InvalidFactory();
        _checkCap(cap);
        FACTORY = factory;
        CLONE_RUNTIME_CODE_HASH = factory.CLONE_RUNTIME_CODE_HASH();
        maxCostPerOp = cap;
        _checkRelayer(relayer_, owner_);
        relayer = relayer_;
        emit RelayerChanged(address(0), relayer_);
        emit MaxCostPerOpChanged(0, cap);
    }

    receive() external payable {
        _deposit(msg.value);
    }

    function withdrawTo(address payable recipient, uint256 amount) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        _withdraw(recipient, amount);
    }

    function setRelayer(address nextRelayer) external onlyOwner {
        _checkRelayer(nextRelayer, owner());
        if (nextRelayer == pendingOwner()) revert InvalidRelayer();
        emit RelayerChanged(relayer, nextRelayer);
        relayer = nextRelayer;
    }

    function setMaxCostPerOp(uint256 cap) external onlyOwner {
        _checkCap(cap);
        emit MaxCostPerOpChanged(maxCostPerOp, cap);
        maxCostPerOp = cap;
    }

    function setPaused(bool value) external onlyOwner {
        paused = value;
        emit PausedSet(value);
    }

    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function transferOwnership(address nextOwner) public override onlyOwner {
        if (nextOwner == relayer) revert InvalidRelayer();
        super.transferOwnership(nextOwner);
    }

    function isOT2Account(address sender) public view returns (bool) {
        if (sender.codehash != CLONE_RUNTIME_CODE_HASH) return false;
        try CofferdamOT2Account(payable(sender)).signer() returns (address s) {
            if (s == address(0)) return false;
            try FACTORY.getAddress(s) returns (address expected) {
                return expected == sender;
            } catch {
                return false;
            }
        } catch {
            return false;
        }
    }

    function _validatePaymasterUserOp(
        PackedUserOperation calldata userOp,
        bytes32,
        uint256 maxCost
    ) internal view override returns (bytes memory, uint256) {
        if (paused) revert SponsorshipPaused();
        // solhint-disable-next-line avoid-tx-origin
        if (tx.origin != relayer || relayer.code.length != 0) revert NotRelayer(tx.origin);
        if (maxCost > maxCostPerOp) revert MaxCostExceeded(maxCost, maxCostPerOp);
        if (!isOT2Account(userOp.sender)) revert NotOT2Account(userOp.sender);
        if (userOp.paymasterAndData.length != PAYMASTER_DATA_LENGTH || ERC4337Utils.paymasterPostOpGasLimit(userOp) != 0) {
            revert InvalidPaymasterData();
        }
        return ("", 0); // Empty context: EntryPoint skips postOp.
    }

    function _checkRelayer(address candidate, address owner_) private view {
        if (candidate == address(0) || candidate == owner_ || candidate.code.length != 0) revert InvalidRelayer();
    }

    function _checkCap(uint256 cap) private pure {
        if (cap == 0) revert ZeroMaxCost();
        if (cap > MAX_COST_CEILING) revert CostCeilingExceeded(cap);
    }
}
