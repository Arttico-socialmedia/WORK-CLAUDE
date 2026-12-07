#!/usr/bin/env node
// Preenche a semana mais recente e completa ainda vazia nas planilhas de metricas do Instagram (Arttico e Tastto).
// Le a estrutura ja existente nas abas mensais (nao cria abas novas, nao mexe em nada alem das celulas de semana).

const https = require("https");
const path = require("path");
const fs = require("fs");

const ENV_PATH = path.join(__dirname, "..", ".env");

function loadEnv() {
  const raw = fs.readFileSync(ENV_PATH, "utf8");
  const env = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^([A-Z_]+)="?(.*?)"?\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

function httpsRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, json: null, raw: data });
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getGoogleAccessToken(env) {
  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: env.GOOGLE_REFRESH_TOKEN,
    grant_type: "refresh_token",
  }).toString();
  const { json } = await httpsRequest(
    {
      hostname: "oauth2.googleapis.com",
      path: "/token",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) },
    },
    body
  );
  if (!json || !json.access_token) throw new Error("Falha ao renovar token do Google: " + JSON.stringify(json));
  return json.access_token;
}

async function sheetsGet(spreadsheetId, range, accessToken) {
  const { json } = await httpsRequest({
    hostname: "sheets.googleapis.com",
    path: `/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}`,
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return json;
}

async function tabExiste(spreadsheetId, tab, accessToken) {
  const r = await sheetsGet(spreadsheetId, `'${tab}'!A1`, accessToken);
  return !(r && r.error);
}

async function sheetsBatchUpdate(spreadsheetId, data, accessToken) {
  const body = JSON.stringify({ valueInputOption: "USER_ENTERED", data });
  const { json } = await httpsRequest(
    {
      hostname: "sheets.googleapis.com",
      path: `/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      },
    },
    body
  );
  return json;
}

async function igInsight(accountId, token, metric, since, until, breakdown) {
  const params = new URLSearchParams({
    metric,
    period: "day",
    metric_type: "total_value",
    since: String(since),
    until: String(until),
    access_token: token,
  });
  if (breakdown) params.set("breakdown", breakdown);
  const { json } = await httpsRequest({
    hostname: "graph.facebook.com",
    path: `/v21.0/${accountId}/insights?${params.toString()}`,
    method: "GET",
  });
  if (!json || json.error) throw new Error(`Erro Instagram (${metric}): ` + JSON.stringify(json && json.error));
  return json.data[0];
}

async function igFollowerDelta(accountId, token, since, until) {
  const params = new URLSearchParams({
    metric: "follower_count",
    period: "day",
    metric_type: "time_series",
    since: String(since),
    until: String(until),
    access_token: token,
  });
  const { json } = await httpsRequest({
    hostname: "graph.facebook.com",
    path: `/v21.0/${accountId}/insights?${params.toString()}`,
    method: "GET",
  });
  if (!json || json.error) throw new Error("Erro Instagram (follower_count): " + JSON.stringify(json && json.error));
  return json.data[0].values.reduce((sum, v) => sum + v.value, 0);
}

function breakdownValue(insight, key) {
  const b = insight.total_value.breakdowns && insight.total_value.breakdowns[0];
  if (!b) return {};
  const out = {};
  for (const r of b.results) out[r.dimension_values[0]] = r.value;
  return out;
}

const MESES = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

function tabNameFor(date) {
  const mes = MESES[date.getMonth()];
  const yy = String(date.getFullYear()).slice(2);
  return `${mes} ${yy}`;
}

function mesAnterior(date) {
  return new Date(date.getFullYear(), date.getMonth() - 1, 1);
}

function parseWeekLabel(label) {
  // ex: "Semana 1 | (01.09 a 06.09 )" -> {start:{d:1,m:9}, end:{d:6,m:9}}
  // tolerante a erros de digitacao comuns: parentese final faltando ("(01.11 a 07.11") e mes com 1 digito ("15.1 a 21.11")
  const m = label.match(/\((\d{1,2})\.(\d{1,2})\s*a\s*(\d{1,2})\.(\d{1,2})/);
  if (!m) return null;
  const start = { d: parseInt(m[1], 10), mo: parseInt(m[2], 10) };
  const end = { d: parseInt(m[3], 10), mo: parseInt(m[4], 10) };
  // mes de inicio absurdo (ex.: "15.1" numa semana que termina em 21.11) -> assume o mes do fim
  if (start.mo !== end.mo && start.mo !== end.mo - 1) start.mo = end.mo;
  return { start, end };
}

async function processarMarca(nome, spreadsheetId, accountId, env, accessToken) {
  console.log(`\n=== ${nome} ===`);
  const hoje = new Date();
  const ant = mesAnterior(hoje);
  const tabAnt = tabNameFor(ant);
  const tabAtual = tabNameFor(hoje);
  const existeAnt = await tabExiste(spreadsheetId, tabAnt, accessToken);
  const existeAtual = await tabExiste(spreadsheetId, tabAtual, accessToken);

  if (existeAnt && existeAtual) await limparSemanasCopiadas(tabAnt, tabAtual, spreadsheetId, accessToken);

  for (const [tab, dataRef, existe] of [[tabAnt, ant, existeAnt], [tabAtual, hoje, existeAtual]]) {
    if (!existe) {
      console.log(`Aba "${tab}" ainda nao existe, pulando (precisa ser criada manualmente).`);
      continue;
    }
    // preenche todas as semanas completas pendentes (uma por vez, da mais antiga para a mais nova)
    for (let n = 0; n < 5; n++) {
      const preencheu = await processarAba(tab, dataRef.getFullYear(), spreadsheetId, accountId, env, accessToken, hoje);
      if (!preencheu) break;
    }
    await garantirFormulasDoMes(tab, spreadsheetId, accessToken);
  }

  if (existeAnt && existeAtual) await sincronizarMesAnterior(tabAnt, tabAtual, spreadsheetId, accessToken);
}

async function processarAba(tab, ano, spreadsheetId, accountId, env, accessToken, hoje) {
  const colG = await sheetsGet(spreadsheetId, `'${tab}'!G21:H25`, accessToken);
  const colJR = await sheetsGet(spreadsheetId, `'${tab}'!J37:Z41`, accessToken);

  const semanasG = colG.values || [];
  const semanasJR = colJR.values || [];

  let alvo = null;
  for (let i = 0; i < semanasG.length; i++) {
    const label = semanasG[i] && semanasG[i][0];
    if (!label) continue;
    const parsed = parseWeekLabel(label);
    if (!parsed) continue; // placeholder tipo "Semana 5 | (XX.XX)"
    const fimSemana = new Date(ano, parsed.end.mo - 1, parsed.end.d, 23, 59, 59);
    const jaTemDado = semanasG[i][1] !== undefined && semanasG[i][1] !== "";
    if (fimSemana < hoje && !jaTemDado) {
      alvo = { rowG: 21 + i, parsed };
      break; // pega a mais antiga ainda vazia
    }
  }

  if (!alvo) {
    console.log(`Nada a preencher em ${tab} (nenhuma semana completa esta pendente).`);
    return false;
  }

  const rowJR = 37 + alvo.rowG - 21; // mesma posicao relativa (Semana1->37, Semana2->38, ...)
  const inicio = new Date(ano, alvo.parsed.start.mo - 1, alvo.parsed.start.d, 0, 0, 0);
  const fim = new Date(ano, alvo.parsed.end.mo - 1, alvo.parsed.end.d + 1, 0, 0, 0);
  const since = Math.floor(inicio.getTime() / 1000);
  const until = Math.floor(fim.getTime() / 1000);

  console.log(`Preenchendo linha da semana ${alvo.rowG - 20} (${inicio.toISOString().slice(0,10)} a ${alvo.parsed.end.d}/${alvo.parsed.end.mo})`);

  const m = await buscarMetricas(accountId, env.INSTAGRAM_ACCESS_TOKEN, since, until);

  const updates = [
    { range: `'${tab}'!H${alvo.rowG}`, values: [[m.followerDelta]] },
    { range: `'${tab}'!K${rowJR}:P${rowJR}`, values: [[m.alcanceGeral, m.alcanceGeral, m.seguidoresAlcance, m.naoSeguidoresAlcance, m.visitasPerfil, m.toquesSite]] },
    { range: `'${tab}'!S${rowJR}:Z${rowJR}`, values: [[m.engajamento, "", "", m.interacoesGeral, m.interacoesGeral, m.interPost, m.interReel, m.interStory]] },
  ];

  const result = await sheetsBatchUpdate(spreadsheetId, updates, accessToken);
  console.log(`Escrito: ${result.totalUpdatedCells} celulas atualizadas em "${tab}".`);
  return true;
}

async function buscarMetricas(accountId, token, since, until) {
  const [reach, engaged, interactions, profileViews, websiteClicks, followerDelta] = await Promise.all([
    igInsight(accountId, token, "reach", since, until, "follow_type"),
    igInsight(accountId, token, "accounts_engaged", since, until),
    igInsight(accountId, token, "total_interactions", since, until, "media_product_type"),
    igInsight(accountId, token, "profile_views", since, until),
    igInsight(accountId, token, "website_clicks", since, until),
    igFollowerDelta(accountId, token, since, until),
  ]);

  const reachBd = breakdownValue(reach);
  const interBd = breakdownValue(interactions);
  if (interBd.AD) {
    console.log(`Aviso: ${interBd.AD} interacoes vieram de conteudo impulsionado (AD) e nao entram em nenhuma coluna (sem coluna propria na planilha).`);
  }

  return {
    followerDelta,
    alcanceGeral: reach.total_value.value,
    seguidoresAlcance: reachBd.FOLLOWER || 0,
    naoSeguidoresAlcance: reachBd.NON_FOLLOWER || 0,
    visitasPerfil: profileViews.total_value.value,
    toquesSite: websiteClicks.total_value.value,
    engajamento: engaged.total_value.value,
    interacoesGeral: interactions.total_value.value,
    interPost: interBd.POST || 0,
    interReel: interBd.REEL || 0,
    interStory: interBd.STORY || 0,
  };
}

// Linha do mes nas tabelas anuais ("Seguidores 2026", "Contas alcancadas/engajamento 2026") da propria aba.
// Segue o padrao que a planilha ja usa: formulas de soma das semanas (=sum(H21:H25), =sum(K37:K41)...).
// So escreve onde a celula esta vazia; nunca sobrescreve formula ou numero que ja exista.
// (Antes buscava o mes inteiro na API, mas a API nao devolve follower_count com mais de 30 dias e quebrava no inicio do mes seguinte.)
const COLS_ALCANCE = ["K", "L", "M", "N", "O", "P"];
const COLS_ENGAJ = ["S", "T", "U", "V", "W", "X", "Y", "Z"];

async function garantirFormulasDoMes(tab, spreadsheetId, accessToken) {
  const mesIndex = MESES.findIndex((m) => tab.startsWith(m));
  if (mesIndex < 0) return;
  const rowSeg = 21 + mesIndex;
  const rowAE = 22 + mesIndex; // tabelas de alcance/engajamento tem 1 linha de cabecalho a mais
  const r = await sheetsGet(spreadsheetId, `'${tab}'!E${rowSeg}`, accessToken);
  const r2 = await sheetsGet(spreadsheetId, `'${tab}'!K${rowAE}:Z${rowAE}`, accessToken);
  const vazio = (v) => v === undefined || v === "";
  const e = r.values && r.values[0] && r.values[0][0];
  const linha = (r2.values && r2.values[0]) || [];
  const updates = [];
  if (vazio(e)) updates.push({ range: `'${tab}'!E${rowSeg}`, values: [["=sum(H21:H25)"]] });
  [...COLS_ALCANCE, ...COLS_ENGAJ].forEach((c) => {
    const v = linha[c.charCodeAt(0) - 75]; // K = indice 0
    if (vazio(v)) updates.push({ range: `'${tab}'!${c}${rowAE}`, values: [[`=sum(${c}37:${c}41)`]] });
  });
  if (!updates.length) return;
  const res = await sheetsBatchUpdate(spreadsheetId, updates, accessToken);
  console.log(`Formulas do resumo de ${MESES[mesIndex]} criadas em "${tab}" (${res.totalUpdatedCells} celulas).`);
}

// Na aba do mes atual (duplicada da anterior), a linha do mes anterior nas tabelas anuais fica congelada
// com os numeros do dia da copia. Quando o mes anterior termina, copia os totais finais dele para ca (valores).
async function sincronizarMesAnterior(tabAnt, tabAtual, spreadsheetId, accessToken) {
  const mesIndex = MESES.findIndex((m) => tabAnt.startsWith(m));
  if (mesIndex < 0) return;
  const rowSeg = 21 + mesIndex;
  const rowAE = 22 + mesIndex;
  const seg = await sheetsGet(spreadsheetId, `'${tabAnt}'!E${rowSeg}`, accessToken);
  const ae = await sheetsGet(spreadsheetId, `'${tabAnt}'!K${rowAE}:Z${rowAE}`, accessToken);
  const num = (v) => (v === undefined || v === "" ? "" : Number(String(v).replace(/\./g, "").replace(",", ".")));
  const segV = seg.values && seg.values[0] ? num(seg.values[0][0]) : "";
  const aeV = ((ae.values && ae.values[0]) || []).map(num);
  while (aeV.length < 16) aeV.push("");
  aeV[6] = ""; // coluna Q (espacador) e R (rotulo do mes) nao sao numeros
  const updates = [
    { range: `'${tabAtual}'!E${rowSeg}`, values: [[segV]] },
    { range: `'${tabAtual}'!K${rowAE}:P${rowAE}`, values: [aeV.slice(0, 6)] },
    { range: `'${tabAtual}'!S${rowAE}:Z${rowAE}`, values: [aeV.slice(8, 16)] },
  ];
  const res = await sheetsBatchUpdate(spreadsheetId, updates, accessToken);
  console.log(`Totais finais de ${MESES[mesIndex]} copiados para "${tabAtual}" (${res.totalUpdatedCells} celulas).`);
}

// Aba nova duplicada da anterior: semanas que ainda nao aconteceram podem vir com os numeros do mes anterior.
// Limpa so as linhas de semana em que (a) o saldo de seguidores (col. H) esta vazio e (b) os numeros sao
// identicos aos da mesma linha na aba anterior, ou seja, sao copia.
async function limparSemanasCopiadas(tabAnt, tabAtual, spreadsheetId, accessToken) {
  const atualH = (await sheetsGet(spreadsheetId, `'${tabAtual}'!H21:H25`, accessToken)).values || [];
  const atual = (await sheetsGet(spreadsheetId, `'${tabAtual}'!K37:Z41`, accessToken)).values || [];
  const ant = (await sheetsGet(spreadsheetId, `'${tabAnt}'!K37:Z41`, accessToken)).values || [];
  const updates = [];
  for (let i = 0; i < 5; i++) {
    const h = atualH[i] && atualH[i][0];
    // compara so as colunas de numeros (K..P = 0..5, S..Z = 8..15); Q e o espacador e R tem o rotulo "Semana N"
    const nums = (row) => { const r = row || []; return [...r.slice(0, 6), ...r.slice(8, 16)].map((v) => (v === undefined ? "" : v)).join("|"); };
    const a = nums(atual[i]);
    const b = nums(ant[i]);
    if ((h === undefined || h === "") && a.replace(/\|/g, "") !== "" && a === b) {
      updates.push({ range: `'${tabAtual}'!K${37 + i}:P${37 + i}`, values: [["", "", "", "", "", ""]] });
      updates.push({ range: `'${tabAtual}'!S${37 + i}:Z${37 + i}`, values: [["", "", "", "", "", "", "", ""]] });
    }
  }
  if (!updates.length) return;
  await sheetsBatchUpdate(spreadsheetId, updates, accessToken);
  console.log(`Limpas ${updates.length / 2} semana(s) copiadas de "${tabAnt}" em "${tabAtual}".`);
}

async function renovarTokenInstagram(env) {
  const params = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: env.META_APP_ID,
    client_secret: env.META_APP_SECRET,
    fb_exchange_token: env.INSTAGRAM_ACCESS_TOKEN,
  });
  const { json } = await httpsRequest({
    hostname: "graph.facebook.com",
    path: `/v21.0/oauth/access_token?${params.toString()}`,
    method: "GET",
  });
  if (!json || !json.access_token) {
    console.log("Aviso: nao foi possivel renovar o token do Instagram, seguindo com o atual. " + JSON.stringify(json));
    return;
  }
  const raw = fs.readFileSync(ENV_PATH, "utf8");
  const atualizado = raw.replace(/INSTAGRAM_ACCESS_TOKEN="[^"]*"/, `INSTAGRAM_ACCESS_TOKEN="${json.access_token}"`);
  fs.writeFileSync(ENV_PATH, atualizado);
  env.INSTAGRAM_ACCESS_TOKEN = json.access_token;
  console.log(`Token do Instagram renovado (novos ${Math.round(json.expires_in / 86400)} dias de validade).`);
}

async function main() {
  const env = loadEnv();
  await renovarTokenInstagram(env);
  const accessToken = await getGoogleAccessToken(env);

  // cada marca roda isolada: um erro numa nao impede a outra de ser atualizada
  let falhas = 0;
  for (const [nome, id, conta] of [
    ["Arttico", "1dJ0U7OyfJmp96boDx5bYFZFn5GlQwgiVwaTjKekoDSs", env.INSTAGRAM_USER_ID_ARTTICO],
    ["Tastto", "1KV5QpcRytdSxwrSoQ5eyME0i2yrXClvk-6OnTgK7S3w", env.INSTAGRAM_USER_ID_TASTTO],
  ]) {
    try {
      await processarMarca(nome, id, conta, env, accessToken);
    } catch (err) {
      falhas++;
      console.error(`ERRO em ${nome}: ${err.message}`);
    }
  }
  if (falhas) process.exitCode = 1;
}

main().catch((err) => {
  console.error("ERRO:", err.message);
  process.exit(1);
});
