const { execFile } = require("node:child_process");
const { downloadPortalXml } = require("./mdfeDownload");
const { inspectLocalXml } = require("./localXml");
const { saveOrganizedXml } = require("./xmlStorage");
const { createLookupSuccessResult } = require("./lookupResult");

const PORTAL_URL = "https://dfe-portal.svrs.rs.gov.br/NFESSL/DownloadXMLDFe";
const LOOKUP_MODE = "nfe-portal-svrs";
const signingCheck = Buffer.from(`
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Security
  $xml = New-Object System.Xml.XmlDocument
  $xml.PreserveWhitespace = $true
  $xml.XmlResolver = $null
  $xml.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())))
  $ns = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
  $ns.AddNamespace('n','http://www.portalfiscal.inf.br/nfe')
  $ns.AddNamespace('s','http://www.w3.org/2000/09/xmldsig#')
  $note = $xml.SelectSingleNode('/n:nfeProc/n:NFe/n:infNFe', $ns)
  $signature = $xml.SelectSingleNode('/n:nfeProc/n:NFe/s:Signature', $ns)
  $digest = $xml.SelectSingleNode('/n:nfeProc/n:protNFe/n:infProt/n:digVal', $ns)
  if (!$note -or !$signature -or !$digest) { exit 1 }
  $signed = New-Object System.Security.Cryptography.Xml.SignedXml($xml)
  $signed.Resolver = $null
  $signed.LoadXml($signature)
  $refs = $signed.SignedInfo.References
  if ($refs.Count -ne 1 -or $refs[0].Uri -cne ('#' + $note.GetAttribute('Id'))) { exit 1 }
  if ([Convert]::ToBase64String($refs[0].DigestValue) -cne $digest.InnerText.Trim()) { exit 1 }
  $cert = $signature.SelectSingleNode('s:KeyInfo/s:X509Data/s:X509Certificate', $ns)
  if (!$cert) { exit 1 }
  $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($cert.InnerText))
  if (!$signed.CheckSignature($certificate, $true)) { exit 1 }
  exit 0
`, "utf16le").toString("base64");

async function validatePortalNfe(buffer, key) {
  if (!inspectLocalXml(buffer.toString("utf8"), key)) {
    throw Object.assign(new Error("XML ou protocolo incompatível com a chave."), { code: "mdfe_xml_invalid" });
  }
  await new Promise((resolve, reject) => {
    const process = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", signingCheck],
      { windowsHide: true, timeout: 10000 }, (error) => {
        if (error) reject(Object.assign(new Error("Assinatura ou digest da NF-e não verificado."), { code: "mdfe_xml_invalid" }));
        else resolve();
      });
    process.stdin.on("error", () => {});
    process.stdin.end(buffer.toString("base64"));
  });
  return buffer;
}

async function processOwnNfeWithPortal({ keys, certificate, downloadsDir, organization, onResult, onProgress,
  download = downloadPortalXml }) {
  const results = new Map();
  const portalErrors = new Map();
  let unavailable;
  for (const key of keys) {
    if (!/^29\d{18}55\d{22}$/.test(key)) continue;
    if (unavailable) {
      portalErrors.set(key, unavailable);
      continue;
    }
    await onProgress?.({ key, type: "portal-xml", lookupMode: LOOKUP_MODE });
    let buffer;
    try {
      buffer = await download(key, certificate, { portalUrl: PORTAL_URL, validate: validatePortalNfe });
    } catch (error) {
      const errorCode = (error.code || "nfe_portal_unavailable").replace(/^mdfe_/, "nfe_");
      const failure = { lookupMode: LOOKUP_MODE, status: "error", errorCode };
      portalErrors.set(key, failure);
      if (!["nfe_xml_invalid", "nfe_download_unavailable"].includes(errorCode)) unavailable = failure;
      continue;
    }
    try {
      const targetFile = await saveOrganizedXml(buffer.toString("utf8"), key, downloadsDir, organization);
      const result = { ...createLookupSuccessResult({ key, targetFile, lookupMode: LOOKUP_MODE }), downloadMethod: LOOKUP_MODE };
      results.set(key, result);
    } catch (error) {
      const result = { key, status: "error", lookupMode: LOOKUP_MODE, errorCode: error.errorCode, message: error.message };
      results.set(key, result);
    }
    await onResult?.(results.get(key));
  }
  for (const key of keys.filter((key) => !results.has(key))) {
    const failure = portalErrors.get(key);
    const result = {
      key,
      lookupMode: LOOKUP_MODE,
      status: "error",
      errorCode: failure?.errorCode || "nfe_portal_unavailable_for_uf",
      message: failure
        ? "O portal autenticado não entregou um XML assinado e verificável."
        : "A consulta pelo portal autenticado está disponível para NF-e da Bahia."
    };
    results.set(key, result);
    await onResult?.(result);
  }
  return keys.map((key) => results.get(key));
}

module.exports = { processOwnNfeWithPortal, validatePortalNfe };
