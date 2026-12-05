import { calendarMonth, calendarToday } from "./calendar-period-model.mjs";
import { downloadFiscalXml, fiscalQueryKeys, rememberFiscalQuery } from "./fiscal-xml-download.js";

const terminal = new Set(["completed", "partial", "empty", "failed", "cancelled", "interrupted"]);
const number = new Intl.NumberFormat("pt-BR");

async function readLookupProgress(response, onResult) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let outcome = {};
  function receive(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === "result") onResult(event);
    if (event.type === "complete" || event.type === "error") outcome = event;
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split("\n");
      buffer = lines.pop();
      for (const line of lines) receive(line);
    }
    receive(buffer);
    return outcome;
  } finally {
    reader.releaseLock();
  }
}

async function request(url, body) {
  const response = await fetch(url, body === undefined ? { cache: "no-store" } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function collectionPeriod(month) {
  const today = calendarToday();
  const currentMonth = `${today.year}-${String(today.month).padStart(2, "0")}`;
  month ||= new Date(Date.UTC(today.year, today.month - 1, 0)).toISOString().slice(0, 7);
  if (month > currentMonth) throw new Error("Selecione um mês que já começou.");
  const model = calendarMonth(...month.split("-").map(Number));
  const lastDay = month === currentMonth ? today.day : model.days;
  return { month, from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` };
}

export function initializeNfeArchive(companyContext) {
  const form = document.querySelector("#nfeArchiveForm");
  const monthInput = document.querySelector("#nfeArchiveMonth");
  const message = document.querySelector("#nfeArchiveMessage");
  const buttons = [...form.querySelectorAll("button")];
  const setBusy = (busy) => buttons.forEach((button) => { button.disabled = busy; });
  const progress = document.querySelector("#nfeProgress");
  const progressBar = document.querySelector("#nfeProgressBar");
  const progressCount = document.querySelector("#nfeProgressCount");
  const captcha = document.querySelector("#nfeCaptchaForm");
  const captchaAnswer = document.querySelector("#nfeCaptchaAnswer");
  const captchaMessage = document.querySelector("#nfeCaptchaMessage");
  let operation;
  function indeterminate() {
    progressBar.removeAttribute("value");
    progressCount.textContent = "";
  }
  function showCount(completed, total) {
    progressBar.max = total;
    progressBar.value = completed;
    progressCount.textContent = `${number.format(completed)} de ${number.format(total)} processadas · ${number.format(Math.floor(100 * completed / total))}%`;
  }

  companyContext.subscribe(() => {
    if (operation && companyContext.selectedCompany?.id !== operation.companyId) {
      operation = undefined;
      captcha.hidden = true;
      progress.hidden = true;
      setBusy(false);
    }
  });

  captcha.addEventListener("submit", async (event) => {
    event.preventDefault();
    const current = operation;
    const { jobId, token } = current || {};
    if (!token || captcha.hidden) return;
    const submit = captcha.querySelector("button");
    submit.disabled = true;
    captchaMessage.textContent = "";
    try {
      await request(`/api/key-collections/${jobId}/captcha`, { token, answer: captchaAnswer.value.trim() });
      if (operation === current && current.token === token) captcha.hidden = true;
    } catch (error) {
      if (operation === current) captchaMessage.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const company = companyContext.selectedCompany;
    if (!company || operation) return;
    const current = operation = { companyId: company.id };
    const isActive = () => operation === current;
    const update = (value) => { if (isActive()) message.textContent = value; };
    setBusy(true);
    indeterminate();
    progress.hidden = false;
    const selectedMonth = monthInput.value;
    const consultOnly = event.submitter?.value === "consult";
    const previous = fiscalQueryKeys(company.id, "nfe");
    try {
      if (!consultOnly) {
        update(previous ? "Preparando o ZIP dos XMLs da consulta…" : "Preparando o ZIP dos XMLs salvos…");
        try {
          await downloadFiscalXml(company.id, "nfe", selectedMonth, "zip", isActive, previous);
          update("ZIP disponível para salvar.");
          return;
        } catch (error) {
          if (error.status !== 404 || previous !== undefined) throw error;
          if (!isActive()) return;
        }
      }
      rememberFiscalQuery(company.id, "nfe", []);
      const { month, from, to } = collectionPeriod(selectedMonth);
      const filters = { companyId: company.id, from, to };
      const query = new URLSearchParams(filters);
      const readKeys = () => request(`/api/key-sheet-keys?${query}`);
      const completeCollection = (job) => job.status === "completed" && job.from === from && job.to === to &&
        job.directions?.includes("entradas") && job.directions.includes("saidas");
      update(`Procurando chaves de NF-e de ${month.split("-").reverse().join("/")}…`);
      let { keys } = await readKeys();
      let canRecordCompletion = false;
      if (keys.length) {
        const saved = await request(`/api/key-sheets?${query}`).catch(() => ({ jobs: [] }));
        canRecordCompletion = saved.jobs.some(completeCollection);
      }
      if (!keys.length && isActive()) {
        const { jobs } = await request(`/api/key-sheets?${query}`);
        if (!isActive()) return;
        let job = jobs.find(({ status }) => !terminal.has(status));
        if (!job) {
          if (jobs.some((entry) => entry.status === "empty" && entry.from === from && entry.to === to &&
            entry.directions.includes("entradas") && entry.directions.includes("saidas"))) {
            throw new Error("A coleta já concluída não encontrou chaves de NF-e para o período.");
          }
          update("Iniciando a coleta de chaves na SEFAZ…");
          job = await request("/api/key-collections", filters);
        }
        current.jobId = job.id;
        while (isActive() && !terminal.has(job.status)) {
          job = await request(`/api/key-collections/${job.id}`);
          if (!isActive()) return;
          const challenge = job.challenge;
          if (challenge && challenge.token !== current.token) {
            current.token = challenge.token;
            document.querySelector("#nfeCaptchaImage").src = challenge.image;
            captchaAnswer.value = "";
            captchaMessage.textContent = "";
            captcha.hidden = false;
            captchaAnswer.focus();
          }
          if (!challenge) captcha.hidden = true;
          update(job.recognizingCaptcha ? "Reconhecendo o código da imagem…" :
            challenge ? "Informe o código solicitado pela SEFAZ para continuar." : "Coletando chaves de NF-e na SEFAZ…");
          if (!terminal.has(job.status)) await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        if (!isActive()) return;
        if (!["completed", "partial", "empty"].includes(job.status)) {
          throw new Error(job.code === "credentials_unavailable" ? "Confira as credenciais SEFAZ no cadastro da empresa." :
            `A coleta de chaves não foi concluída${job.code ? ` (${job.code})` : ""}.`);
        }
        canRecordCompletion = completeCollection(job);
        ({ keys } = await readKeys());
      }
      if (!isActive()) return;
      if (!keys.length) throw new Error("Nenhuma chave de NF-e foi encontrada para o período.");
      const cnpj = String(company.cnpj || company.document || "").replace(/\D/g, "");
      update(`Consultando os XMLs de ${keys.length} NF-e…`);
      showCount(0, keys.length);
      const response = await fetch("/api/process-items", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: keys.map((key) => ({ key })),
          ...(/^\d{14}$/.test(cnpj) ? { organization: { type: "auto", cnpj, requireXmlMetadata: true } } : {}),
          ...(canRecordCompletion && /^\d{14}$/.test(cnpj) ? { completionCompanyId: company.id } : {})
        })
      });
      if (!response.ok) throw new Error((await response.json()).error);
      const available = new Set();
      const capture = (result) => {
        if (result?.status === "success" && /^\d{44}$/.test(result.key)) available.add(result.key);
      };
      const outcome = await readLookupProgress(response, ({ completed, total, result }) => {
        capture(result);
        if (isActive() && Number.isFinite(completed) && total > 0) showCount(completed, total);
      });
      if (!isActive()) return;
      if (outcome.calendarUpdated) await companyContext.refresh().catch(() => {});
      if (!isActive()) return;
      for (const result of outcome.results || []) capture(result);
      rememberFiscalQuery(company.id, "nfe", available);
      if (!available.size) throw new Error(outcome.error || "Nenhum XML da consulta ficou disponível para baixar.");
      const failed = keys.length - available.size;
      if (consultOnly) {
        update(`${available.size} XML(s) da consulta disponível(is) para baixar.${failed > 0 ? ` ${failed} indisponível(is).` : ""}`);
        return;
      }
      indeterminate();
      update("Preparando o ZIP dos XMLs disponíveis…");
      try {
        await downloadFiscalXml(company.id, "nfe", selectedMonth, "zip", isActive, [...available]);
      } catch (error) {
        throw new Error(outcome.error || (error.status === 404 ? "As chaves foram encontradas, mas nenhum XML ficou disponível para baixar no período." : error.message));
      }
      if (failed > 0) {
        update(`ZIP disponível para salvar. ${failed} XML(s) da consulta ficaram indisponíveis.`);
        return;
      }
      update("ZIP disponível para salvar.");
    } catch (error) {
      update(error.message);
    } finally {
      if (isActive()) {
        operation = undefined;
        captcha.hidden = true;
        progress.hidden = true;
        setBusy(false);
      }
    }
  });
}
