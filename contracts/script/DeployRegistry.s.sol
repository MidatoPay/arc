// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {MidatoInvoiceRegistry} from "../src/MidatoInvoiceRegistry.sol";

/// Deployment of the registry (plan 8.5, T24). Irreversible and pays real gas: run it only
/// with explicit authorization, with the key in a Foundry keystore, never on the command line:
///   forge script script/DeployRegistry.s.sol --rpc-url $ARC_RPC --account midato-registry \
///     --broadcast --with-gas-price 40gwei --priority-gas-price 0
contract DeployRegistry is Script {
    function run() external returns (MidatoInvoiceRegistry registry) {
        address admin = vm.envAddress("FACTORING_REGISTRY_ADMIN");
        address operator = vm.envAddress("FACTORING_REGISTRY_OPERATOR");
        require(block.chainid == 5042, "Arc Mainnet only");
        vm.startBroadcast();
        registry = new MidatoInvoiceRegistry(admin, operator);
        vm.stopBroadcast();
        console.log("MidatoInvoiceRegistry", address(registry));
    }
}
