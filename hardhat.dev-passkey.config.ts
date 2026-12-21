// Local isolation tests only. No remote network or deployer is available here.
import base from './hardhat.config';
if (process.env.BASE_FORK === '1') throw new Error('Run without a fork');
export default { ...base, defaultNetwork: 'hardhat', networks: { hardhat: { chainId: 84532 } } };
