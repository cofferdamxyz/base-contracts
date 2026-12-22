// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract MockOT2Announcer {
    bool public reject;
    bytes32 public lastActivePaymentHash;

    event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata);

    function setReject(bool value) external {
        reject = value;
    }

    function announce(uint256 schemeId, address stealthAddress, bytes calldata ephemeralPubKey, bytes calldata metadata) external {
        require(!reject, "announcement rejected");
        (bool ok, bytes memory ret) = msg.sender.staticcall(abi.encodeWithSignature("activePaymentHash()"));
        lastActivePaymentHash = (ok && ret.length == 32) ? abi.decode(ret, (bytes32)) : bytes32(uint256(1));
        emit Announcement(schemeId, stealthAddress, msg.sender, ephemeralPubKey, metadata);
    }
}
