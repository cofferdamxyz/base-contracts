// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {IAuthorityModule, Tier} from "../interfaces/IAuthorityModule.sol";

/// @notice Disposable Base Sepolia development credentials only. Install in a separate
///         module registry. The ordinary Cofferdam authority never accepts this RP.
/// @dev As for the production module, the platform enforces app association. This
///      verifier binds the RP, not an APK or a specific frontend under the RP.
contract SepoliaDevPasskeyAuthority is IAuthorityModule {
    error WrongChain();

    bytes32 public constant DEV_RP_ID_HASH = sha256("cofferdam-dev.pages.dev");

    constructor() {
        if (block.chainid != 84532) revert WrongChain();
    }

    function tier() external pure returns (Tier) {
        return Tier.High;
    }

    function kind() external pure returns (bytes32) {
        return keccak256("passkey");
    }

    function isValidSignature(address, bytes32 digest, bytes calldata config, bytes calldata signature)
        external
        view
        returns (bool)
    {
        if (block.chainid != 84532 || config.length != 64) return false;
        (bool ok, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature);
        if (!ok || auth.authenticatorData.length < 37) return false;
        if (bytes32(auth.authenticatorData[0:32]) != DEV_RP_ID_HASH) return false;
        (bytes32 qx, bytes32 qy) = abi.decode(config, (bytes32, bytes32));
        return WebAuthn.verify(abi.encodePacked(digest), auth, qx, qy, true);
    }
}
