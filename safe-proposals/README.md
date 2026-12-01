# Safe proposals

Records of `scripts/safe-propose.ts`: the Transaction Builder file and the proposal `scripts/safe-readback.ts` checks an execution against. Fork and local runs are ignored by git.

## `baseSepoliaRehearsal.rehearsal-1` (a throwaway rehearsal on Base Sepolia, 2026-12-01)

The Safe is `0x6B289c4da7e5221131D3e9B07F271259919823b0`. The relayers, registrars, attester and creator are placeholder addresses. Every execution succeeded.

| Nonce | Executed call | Execution | Prepared hash |
|---|---|---|---|
| 0 | paymaster-pause | `0x109c876166002d23ed8a9349817342b36f14244c65f9e08aedd337ceac5001b3` | matches |
| 1 | paymaster-unpause | `0xf000e5827c6ca4dc7b4a359cec799e5f7ca4f4b82d8743f2306f15080bd6022b` | matches |
| 2 | pause (identity registry) | the same | matches |
| 3 | ceremony-attester-add | the same | matches |
| 4 | paymaster-set-relayer | the same | matches |
| 5 | anchor-registrar-schedule | the same | matches |
| 6 | ceremony-attester-remove | `0xce87565646c5ca86fdb0939de0eba7be00357909399cf161094d466711dd9d33` | matches |
| 7 | anchor-registrar-remove | the same | **differs**: prepared for nonce 8, executed as `0x78811ee2bd2f2339917cbacd693eebd5f7ab9aef92f6af7917e8a05ad138cc70` |
| 8 | unpause (identity registry) | the same | **differs**: prepared for nonce 7, executed as `0xef4671123fce9cf50e10bbaf9538cfe3ade78371afb5bc945b7fa7692ef80355` |
| 9 | anchor-registrar-add | `0x99c4879dc71780e55589ccb2841454d492842b143af6f5728d46812cb303b978` | matches |
| 10 | escrow-authorize | the same | matches |
| 11 | paymaster-deposit | `0x6ff058f69878983018f86c656bff285b8808620253f8bf4701f8451b983ea5ef` | matches |
| 12 | paymaster-withdraw | `0x50d1df2f7259008e32291a5b839d147e7fa0c4f59420236b10b18edfadba77fe` | matches |

The calls of nonces 7 and 8 are the prepared ones, signed in the other order; `safe-readback.ts` refuses both records, as it should.
