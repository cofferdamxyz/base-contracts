import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

import { HANDLES_KEYS, deploymentsPath, handlesDeploymentsPath, readDeployments } from '../scripts/lib/deployments';

// The handle anchor's own deployments file on Base mainnet (the founder,
// 2026-11-28): handles outlive account generations, so every generation's
// scripts read the one anchor from deployments/<network>.handles.json.

const NET = 'unitHandlesTest';
const MAINNET = 8453n;
const A = '0x' + '11'.repeat(20);
const B = '0x' + '22'.repeat(20);
const SAFE = '0x' + '33'.repeat(20);

describe('the handle anchor’s own deployments file (scripts/lib/deployments.ts)', function () {
  const saved = process.env.GENERATION;
  const files: string[] = [];
  const write = (file: string, body: unknown) => {
    fs.writeFileSync(file, JSON.stringify(body));
    files.push(file);
  };
  afterEach(function () {
    for (const f of files.splice(0)) fs.rmSync(f, { force: true });
    if (saved === undefined) delete process.env.GENERATION;
    else process.env.GENERATION = saved;
  });

  it('is one file per network, apart from every generation', function () {
    expect(path.basename(handlesDeploymentsPath(NET))).to.equal(`${NET}.handles.json`);
    expect(HANDLES_KEYS).to.deep.equal(['CofferdamHandleAnchor', 'CofferdamHandleAnchorSafe']);
  });

  it('reserves GENERATION=handles', function () {
    process.env.GENERATION = 'handles';
    expect(() => deploymentsPath(NET, MAINNET)).to.throw(/reserved/);
  });

  it("lets every generation read the anchor, and refuses a generation file that names another one", function () {
    write(handlesDeploymentsPath(NET), { CofferdamHandleAnchor: { address: A }, CofferdamHandleAnchorSafe: { address: SAFE }, Other: { address: B } });
    for (const gen of ['gen-one', 'gen-two']) {
      process.env.GENERATION = gen;
      write(deploymentsPath(NET, MAINNET), { CofferdamSafe: { address: SAFE } });
      const r = readDeployments(NET, MAINNET);
      expect(r.CofferdamHandleAnchor.address).to.equal(A);
      expect(r.CofferdamHandleAnchorSafe.address).to.equal(SAFE);
      expect(r.CofferdamSafe.address).to.equal(SAFE);
      expect(r.Other, 'only the anchor keys come from the handles file').to.equal(undefined);
    }
    process.env.GENERATION = 'gen-three';
    write(deploymentsPath(NET, MAINNET), { CofferdamHandleAnchor: { address: B } });
    expect(() => readDeployments(NET, MAINNET)).to.throw(/one anchor serves every generation/);
  });

  it('is never read off Base mainnet', function () {
    write(handlesDeploymentsPath(NET), { CofferdamHandleAnchor: { address: A } });
    expect(readDeployments(NET, 84532n).CofferdamHandleAnchor).to.equal(undefined);
  });
});
