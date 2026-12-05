document.querySelector("#manualNotesButton").addEventListener("click", () => {
  window.location.assign("/consultas");
});
document.querySelector("#automaticNotesButton").addEventListener("click", () => {
  window.location.assign("/notas-automaticas");
});
document.querySelector("#keySheetsButton").addEventListener("click", () => window.location.assign("/planilhas-chaves"));

const desktop = window.consultaDanfeDesktop;
document.querySelector("#procuratorsButton").addEventListener("click", async () => {
  if (desktop?.openCompanyRegistration) {
    try { await desktop.openCompanyRegistration({ proxy: true }); }
    catch { window.alert("Não foi possível abrir o cadastro de procuradores."); }
  } else {
    window.location.assign("/cadastro-empresa?proxy=1");
  }
});
if (desktop?.isDesktop) {
  document.body.classList.add("is-desktop");
  document.querySelector(".login-window-actions").hidden = false;
  document.querySelector("#menuMinimize").addEventListener("click", () => desktop.minimizeWindow());
  document.querySelector("#menuClose").addEventListener("click", () => desktop.closeWindow());
}
