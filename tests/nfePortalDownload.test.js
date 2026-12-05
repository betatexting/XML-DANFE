const test = require("node:test");
const assert = require("node:assert/strict");
const { processOwnNfeWithPortal } = require("../src/nfePortalDownload");

test("Bahia emission leaves the key pending when the authenticated XML portal fails", async () => {
  const key = "29261112345678000195550040000000011000000001";
  const certificate = { cnpj: key.slice(6, 20), pfx: Buffer.alloc(1) };
  const stages = [];
  const [result] = await processOwnNfeWithPortal({
    keys: [key],
    certificate,
    download: async (requested, credential, options) => {
      stages.push("portal");
      assert.equal(requested, key);
      assert.equal(credential, certificate);
      assert.equal(new URL(options.portalUrl).pathname, "/NFESSL/DownloadXMLDFe");
      await assert.rejects(options.validate(Buffer.from("<nfeProc/>"), key), { code: "mdfe_xml_invalid" });
      throw Object.assign(new Error("Portal denied access"), { code: "mdfe_portal_denied" });
    }
  });
  assert.deepEqual(stages, ["portal"]);
  assert.equal(result.lookupMode, "nfe-portal-svrs");
  assert.equal(result.errorCode, "nfe_portal_denied");
});
