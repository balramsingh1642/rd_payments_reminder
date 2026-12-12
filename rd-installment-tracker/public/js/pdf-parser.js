/**
 * Client-side + Backend-bridged PDF, CSV, and Text table parser for RD schedules.
 * Supports: Account No | Account Name | Denomination | Month Paid Upto | Next RD Installment Due Date
 */
(function (global) {
  "use strict";

  const DATE_PATTERN = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[-\s/.][A-Za-z]{3,9}[-\s/.]\d{2,4})$/;
  const MONTH_WORD_RE = /^(?:jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)$/i;
  const CURRENCY_ONLY_RE = /^(?:rs\.?|inr|₹|\/-|cr\.?|dr\.?)$/i;

  const HEADER_KEYWORDS = [
    "account no",
    "account number",
    "a/c no",
    "ac no",
    "account name",
    "denomination",
    "installment amount",
    "month paid",
    "next rd",
    "installment due",
    "due date",
    "s.no",
    "sr no",
    "sl no",
    "page ",
    "grand total",
    "deposit accounts",
    "department of post",
    "account id(s)",
    "dopagent",
    "https://",
    "http://",
  ];

  function looksLikeHeader(line) {
    const low = String(line || "").toLowerCase().trim();
    if (!low) return true;
    if (
      low.startsWith("http://") ||
      low.startsWith("https://") ||
      low.startsWith("account id") ||
      low.startsWith("printed on") ||
      low.startsWith("please link") ||
      low.startsWith("select mode")
    ) {
      return true;
    }
    if (low.includes("department of post") || low.includes("deposit accounts") || low.includes("dopagent")) {
      return true;
    }
    let hits = 0;
    for (const kw of HEADER_KEYWORDS) {
      if (low.includes(kw)) hits++;
    }
    return hits >= 2 || low.startsWith("page ") || low.startsWith("total ") || low.startsWith("grand total");
  }

  function coalesceTokens(tokens) {
    const raw = tokens.map((t) => String(t || "").trim()).filter(Boolean);
    const out = [];
    let i = 0;
    const n = raw.length;

    while (i < n) {
      let cur = raw[i];

      if (CURRENCY_ONLY_RE.test(cur)) {
        if (/^(?:\/-|cr\.?|dr\.?)$/i.test(cur)) {
          i++;
          continue;
        }
        if (i + 1 < n && /\d/.test(raw[i + 1])) {
          out.push(raw[i + 1]);
          i += 2;
          continue;
        }
        i++;
        continue;
      }

      cur = cur.replace(/\s+(?:cr\.?|dr\.?|\/-)$/i, "").trim();

      if (
        i + 2 < n &&
        /^\d{1,2}$/.test(cur) &&
        MONTH_WORD_RE.test(raw[i + 1].replace(/[,.]/g, "")) &&
        /^\d{2,4}$/.test(raw[i + 2])
      ) {
        out.push(`${cur}-${raw[i + 1].replace(/[,.]/g, "")}-${raw[i + 2]}`);
        i += 3;
        continue;
      }

      if (i + 2 < n && /^\d{1,2}$/.test(cur) && raw[i + 1] === "/" && /^\d{1,2}$/.test(raw[i + 2])) {
        out.push(`${cur}/${raw[i + 2]}`);
        i += 3;
        continue;
      }

      if (i + 1 < n && /^\d{1,2}$/.test(cur) && /^(?:months?|mos?|m)$/i.test(raw[i + 1])) {
        out.push(cur);
        i += 2;
        continue;
      }

      out.push(cur);
      i++;
    }
    return out;
  }

  function parseTokensToRecord(tokens) {
    const cleaned = coalesceTokens(tokens);
    if (cleaned.length < 4) return null;
    if (looksLikeHeader(cleaned.join(" "))) return null;

    const dateCandidates = [];
    for (let i = cleaned.length - 1; i >= 3; i--) {
      const candidate = cleaned[i].replace(/^[,;|\s]+|[,;|\s]+$/g, "");
      if (DATE_PATTERN.test(candidate)) {
        const dt = global.RDEngine.parseDateFlexible(candidate);
        if (dt) dateCandidates.push({ idx: i, dt });
      }
    }

    for (const { idx: dateIdx, dt: parsedDate } of dateCandidates) {
      const monthsToken = cleaned[dateIdx - 1];
      const denomToken = cleaned[dateIdx - 2];
      if (!/\d/.test(monthsToken) || !/\d/.test(denomToken)) continue;

      const monthsPaid = global.RDEngine.parseMonthsPaid(monthsToken);
      const denomination = global.RDEngine.parseAmount(denomToken);
      if (denomination <= 0 || monthsPaid > 60) continue;

      const leftTokens = cleaned.slice(0, dateIdx - 2);
      if (leftTokens.length < 2) continue;

      let startIdx = 0;
      if (
        leftTokens.length >= 3 &&
        /^\d{1,4}\.?$/.test(leftTokens[0]) &&
        /\d{4,}/.test(leftTokens[1])
      ) {
        startIdx = 1;
      }

      let accountNo = leftTokens[startIdx].trim();
      let accountName = leftTokens.slice(startIdx + 1).join(" ").trim();
      const glued = accountNo.match(/^(\d{6,})([A-Za-z].*)$/);
      if (glued) {
        accountNo = glued[1];
        accountName = `${glued[2]} ${accountName}`.trim();
      }
      if (!/\d{3,}/.test(accountNo) || !/[A-Za-z]/.test(accountName)) continue;

      return {
        account_no: accountNo,
        account_name: accountName,
        denomination,
        months_paid: monthsPaid,
        next_due_date: parsedDate,
        cycle: global.RDEngine.inferCycle(parsedDate),
      };
    }

    return null;
  }

  function tryParseRow(cells) {
    let rec = parseTokensToRecord(cells);
    if (rec) return rec;
    if (cells.length === 1) {
      rec = parseTokensToRecord(cells[0].trim().split(/\s{2,}|\t+|\s*\|\s*/));
      if (rec) return rec;
    }
    return parseTokensToRecord(cells.join(" ").split(/\s+/));
  }

  function parseRowsWithMultilineFallback(rows) {
    const records = [];
    const skipped = [];
    let buffer = [];

    for (const cells of rows) {
      const lineText = cells.map((c) => String(c || "").trim()).filter(Boolean).join(" ");
      if (!lineText || looksLikeHeader(lineText)) {
        buffer = [];
        continue;
      }

      const rec = tryParseRow(cells);
      if (rec) {
        records.push(rec);
        buffer = [];
        continue;
      }

      buffer.push(...cells.map((c) => String(c || "").trim()).filter(Boolean));
      if (buffer.length >= 4) {
        const combined = tryParseRow(buffer);
        if (combined) {
          records.push(combined);
          buffer = [];
          continue;
        }
      }
      if (buffer.length > 12) {
        skipped.push(buffer.slice(0, 6).join(" | "));
        buffer = buffer.slice(1);
      }
    }

    if (buffer.length) {
      const txt = buffer.join(" | ");
      if (txt && !looksLikeHeader(txt)) skipped.push(txt);
    }

    return { records, skipped };
  }

  function parseTextTable(text) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) {
      return { records: [], total_rows_scanned: 0, skipped_rows: [], raw_preview: [] };
    }

    const sample = lines.slice(0, 5).join("\n");
    const nonThousandCommas = lines
      .slice(0, 5)
      .reduce((acc, ln) => acc + (ln.match(/,(?!\d{2,3}(?:\D|$))/g) || []).length, 0);
    const hasTabOrWideSpace = sample.includes("\t") || /\s{2,}/.test(sample);
    const isCsv = nonThousandCommas >= 3 || (!hasTabOrWideSpace && (lines[0].match(/,/g) || []).length >= 3);
    const rows = lines.map((line) => {
      if (isCsv) {
        const cells = [];
        let cur = "";
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') {
            inQuotes = !inQuotes;
          } else if (ch === "," && !inQuotes) {
            cells.push(cur.trim());
            cur = "";
          } else {
            cur += ch;
          }
        }
        cells.push(cur.trim());
        return cells;
      }
      return line.split(/\t+|\s{2,}|\s*\|\s*/);
    });

    const { records, skipped } = parseRowsWithMultilineFallback(rows);
    return {
      records,
      total_rows_scanned: rows.length,
      skipped_rows: skipped.slice(0, 25),
      raw_preview: rows.slice(0, 25).map((r) => r.join(" | ")),
    };
  }

  // --- Optional CDN pdf.js loader for full CID/Unicode PDF support on static hosts ---
  let pdfJsLoadPromise = null;
  function loadPdfJs() {
    if (global.pdfjsLib) return Promise.resolve(global.pdfjsLib);
    if (typeof document === "undefined") return Promise.resolve(null);
    if (pdfJsLoadPromise) return pdfJsLoadPromise;

    pdfJsLoadPromise = new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
      script.async = true;
      script.onload = () => {
        if (global.pdfjsLib) {
          global.pdfjsLib.GlobalWorkerOptions.workerSrc =
            "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
          resolve(global.pdfjsLib);
        } else {
          resolve(null);
        }
      };
      script.onerror = () => resolve(null);
      document.head.appendChild(script);
    });
    return pdfJsLoadPromise;
  }

  async function parseViaPdfJs(arrayBuffer) {
    const pdfjsLib = await loadPdfJs();
    if (!pdfjsLib) return null;

    const doc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const allRows = [];

    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const spans = content.items
        .filter((it) => it.str && it.str.trim())
        .map((it) => ({
          x: it.transform[4],
          y: it.transform[5],
          text: it.str.trim(),
        }));

      spans.sort((a, b) => {
        const yDiff = Math.round(b.y / 4.5) * 4.5 - Math.round(a.y / 4.5) * 4.5;
        return yDiff !== 0 ? yDiff : a.x - b.x;
      });

      const lines = [];
      let curY = null;
      for (const sp of spans) {
        if (curY === null || Math.abs(sp.y - curY) > 4.5) {
          lines.push([sp]);
          curY = sp.y;
        } else {
          lines[lines.length - 1].push(sp);
        }
      }

      for (const line of lines) {
        line.sort((a, b) => a.x - b.x);
        allRows.push(line.map((s) => s.text));
      }
    }

    const { records, skipped } = parseRowsWithMultilineFallback(allRows);
    return {
      records,
      total_rows_scanned: allRows.length,
      skipped_rows: skipped.slice(0, 25),
      raw_preview: allRows.slice(0, 25).map((r) => r.join(" | ")),
      extractor_used: "pdfjs-browser",
    };
  }

  // --- Pure-JS offline PDF fallback parser ---
  async function inflateBytes(uint8) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("Browser DecompressionStream unavailable.");
    }
    const ds = new DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    writer.write(uint8);
    writer.close();
    const res = new Response(ds.readable);
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  function decodeLatin1(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function decodePdfLiteral(raw) {
    let out = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "\\" && i + 1 < raw.length) {
        const nxt = raw[i + 1];
        if (nxt === "n") { out += "\n"; i++; }
        else if (nxt === "r") { out += "\r"; i++; }
        else if (nxt === "t") { out += "\t"; i++; }
        else if (nxt === "(" || nxt === ")" || nxt === "\\") { out += nxt; i++; }
        else if (/[0-7]/.test(nxt)) {
          const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
          out += String.fromCharCode(parseInt(oct, 8));
          i += oct.length;
        } else {
          out += nxt; i++;
        }
      } else {
        out += ch;
      }
    }
    return out;
  }

  function parseToUnicodeCmap(text, cmap) {
    const bfcharBlocks = text.match(/beginbfchar[\s\S]*?endbfchar/g) || [];
    for (const blk of bfcharBlocks) {
      const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let m;
      while ((m = re.exec(blk)) !== null) {
        let str = "";
        for (let i = 0; i < m[2].length; i += 4) {
          str += String.fromCharCode(parseInt(m[2].slice(i, i + 4), 16));
        }
        cmap[m[1].toUpperCase()] = str;
      }
    }
    const bfrangeBlocks = text.match(/beginbfrange[\s\S]*?endbfrange/g) || [];
    for (const blk of bfrangeBlocks) {
      const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let m;
      while ((m = re.exec(blk)) !== null) {
        const sVal = parseInt(m[1], 16);
        const eVal = parseInt(m[2], 16);
        const dVal = parseInt(m[3], 16);
        const width = m[1].length;
        if (eVal - sVal <= 512) {
          for (let off = 0; off <= eVal - sVal; off++) {
            const key = (sVal + off).toString(16).toUpperCase().padStart(width, "0");
            cmap[key] = String.fromCharCode(dVal + off);
          }
        }
      }
    }
  }

  function decodeHexString(hexRaw, cmap) {
    const hex = hexRaw.replace(/\s+/g, "").toUpperCase();
    if (!hex) return "";
    if (cmap && Object.keys(cmap).length > 0 && hex.length % 4 === 0) {
      let out = "";
      let hit = false;
      for (let i = 0; i < hex.length; i += 4) {
        const code = hex.slice(i, i + 4);
        if (cmap[code]) {
          out += cmap[code];
          hit = true;
        } else {
          out += String.fromCharCode(parseInt(code, 16));
        }
      }
      if (hit) return out;
    }
    let txt = "";
    for (let h = 0; h < hex.length; h += 2) {
      txt += String.fromCharCode(parseInt(hex.slice(h, h + 2).padEnd(2, "0"), 16));
    }
    return txt;
  }

  function extractSpansFromStream(streamStr, cmap) {
    const spans = [];
    const tokens = [];
    let i = 0;
    const n = streamStr.length;

    while (i < n) {
      const ch = streamStr[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === "%") {
        while (i < n && streamStr[i] !== "\n" && streamStr[i] !== "\r") i++;
        continue;
      }
      if (ch === "(") {
        i++;
        let depth = 1;
        const start = i;
        while (i < n && depth > 0) {
          if (streamStr[i] === "\\") { i += 2; continue; }
          if (streamStr[i] === "(") depth++;
          else if (streamStr[i] === ")") {
            depth--;
            if (depth === 0) break;
          }
          i++;
        }
        tokens.push({ type: "str", val: decodePdfLiteral(streamStr.slice(start, i)) });
        i++;
        continue;
      }
      if (ch === "<" && streamStr[i + 1] !== "<") {
        i++;
        const start = i;
        while (i < n && streamStr[i] !== ">") i++;
        tokens.push({ type: "str", val: decodeHexString(streamStr.slice(start, i), cmap) });
        i++;
        continue;
      }
      if (ch === "[") { tokens.push({ type: "arr_start" }); i++; continue; }
      if (ch === "]") { tokens.push({ type: "arr_end" }); i++; continue; }

      const start = i;
      while (i < n && !/[\s()<>[\]{}/%]/.test(streamStr[i])) i++;
      if (i === start) { i++; continue; }
      const word = streamStr.slice(start, i);
      const num = Number(word);
      if (!isNaN(num) && word !== "") {
        tokens.push({ type: "num", val: num });
      } else {
        tokens.push({ type: "op", val: word });
      }
    }

    let operands = [];
    let inArr = false;
    let arrItems = [];
    let tx = 0, ty = 0, leading = 14;

    for (const tok of tokens) {
      if (tok.type === "arr_start") { inArr = true; arrItems = []; continue; }
      if (tok.type === "arr_end") { inArr = false; operands.push({ type: "arr", val: arrItems }); continue; }
      if (inArr) { arrItems.push(tok); continue; }
      if (tok.type === "num" || tok.type === "str") { operands.push(tok); continue; }

      const op = tok.val;
      if (op === "BT") { tx = 0; ty = 0; }
      else if (op === "Tm") {
        const nums = operands.filter((o) => o.type === "num").slice(-6);
        if (nums.length === 6) { tx = nums[4].val; ty = nums[5].val; }
      } else if (op === "Td" || op === "TD") {
        const nums = operands.filter((o) => o.type === "num").slice(-2);
        if (nums.length === 2) {
          tx += nums[0].val;
          ty += nums[1].val;
          if (op === "TD") leading = -nums[1].val;
        }
      } else if (op === "TL" && operands.length) {
        const last = operands[operands.length - 1];
        if (last.type === "num") leading = last.val;
      } else if (op === "T*") {
        ty -= leading;
      } else if (op === "Tj" || op === "'" || op === '"') {
        if (op !== "Tj") ty -= leading;
        const strs = operands.filter((o) => o.type === "str");
        if (strs.length) {
          const text = strs[strs.length - 1].val;
          if (text.trim()) {
            spans.push({ x: tx, y: ty, text: text.trim() });
            tx += text.length * 4.5;
          }
        }
      } else if (op === "TJ" && operands.length) {
        const last = operands[operands.length - 1];
        if (last.type === "arr") {
          let txt = "";
          for (const it of last.val) {
            if (it.type === "str") txt += it.val;
            else if (it.type === "num" && it.val < -180) txt += " ";
          }
          if (txt.trim()) {
            spans.push({ x: tx, y: ty, text: txt.trim() });
            tx += txt.length * 4.5;
          }
        }
      }
      operands = [];
    }
    return spans;
  }

  async function parsePdfClientSide(arrayBuffer) {
    // Prefer Mozilla pdf.js in browser if available
    try {
      const pdfJsRes = await parseViaPdfJs(arrayBuffer.slice(0));
      if (pdfJsRes && pdfJsRes.total_rows_scanned > 0) {
        return pdfJsRes;
      }
    } catch (_) {
      // Offline / CDN unreachable -> continue with pure-JS parser
    }

    const bytes = new Uint8Array(arrayBuffer);
    const latin = decodeLatin1(bytes);
    const regex = /stream[\r\n]+([\s\S]*?)[\r\n]*endstream/g;
    const streams = [];
    const cmap = {};
    let match;

    while ((match = regex.exec(latin)) !== null) {
      const startOffset = match.index + match[0].indexOf(match[1]);
      const endOffset = startOffset + match[1].length;
      const headerWindow = latin.slice(Math.max(0, match.index - 300), match.index);
      const rawSlice = bytes.slice(startOffset, endOffset);

      let decodedText = "";
      if (headerWindow.includes("/FlateDecode") || headerWindow.includes("/Fl")) {
        for (const trim of [0, 1, 2]) {
          try {
            const sub = trim ? rawSlice.slice(0, rawSlice.length - trim) : rawSlice;
            const out = await inflateBytes(sub);
            decodedText = decodeLatin1(out);
            break;
          } catch (_) {
            // try next trim
          }
        }
      }
      if (!decodedText && (match[1].includes("BT") || match[1].includes("beginbfchar"))) {
        decodedText = match[1];
      }
      if (decodedText) {
        if (decodedText.includes("beginbfchar")) parseToUnicodeCmap(decodedText, cmap);
        streams.push(decodedText);
      }
    }

    const allRows = [];
    for (const decodedText of streams) {
      if (!decodedText.includes("BT") && !decodedText.includes("Tj") && !decodedText.includes("TJ")) {
        continue;
      }
      const spans = extractSpansFromStream(decodedText, cmap);
      if (!spans.length) continue;

      spans.sort((a, b) => {
        const yDiff = Math.round(b.y / 4.5) * 4.5 - Math.round(a.y / 4.5) * 4.5;
        return yDiff !== 0 ? yDiff : a.x - b.x;
      });

      const lines = [];
      let curY = null;
      for (const sp of spans) {
        if (curY === null || Math.abs(sp.y - curY) > 4.5) {
          lines.push([sp]);
          curY = sp.y;
        } else {
          lines[lines.length - 1].push(sp);
        }
      }
      for (const line of lines) {
        line.sort((a, b) => a.x - b.x);
        allRows.push(line.map((s) => s.text));
      }
    }

    const { records, skipped } = parseRowsWithMultilineFallback(allRows);
    return {
      records,
      total_rows_scanned: allRows.length,
      skipped_rows: skipped.slice(0, 25),
      raw_preview: allRows.slice(0, 25).map((r) => r.join(" | ")),
      extractor_used: "js-fallback",
    };
  }

  function generateSamplePdfBlob(refDateISO) {
    const ref = refDateISO || global.RDEngine.todayISO();
    const [y, m] = ref.split("-").map(Number);
    const pad2 = (n) => String(n).padStart(2, "0");
    const lastDay = new Date(y, m, 0).getDate();
    const nextM = m === 12 ? 1 : m + 1;
    const nextY = m === 12 ? y + 1 : y;
    const prevM = m === 1 ? 12 : m - 1;
    const prevY = m === 1 ? y - 1 : y;
    const prevLast = new Date(prevY, prevM, 0).getDate();
    const advM = ((m + 1) % 12) + 1;
    const advY = m + 2 > 12 ? y + 1 : y;

    const rows = [
      ["Account No", "Account Name", "Denomination", "Month Paid Upto", "Next RD Installment Due Date"],
      ["020045123456", "Ramesh Kumar Sharma", "1000", "18", `15-${pad2(m)}-${y}`],
      ["020045129821", "Priya Verma", "2500", "24", `${pad2(lastDay)}-${pad2(m)}-${y}`],
      ["020045134019", "Amitabh Patel", "1500", "11", `15-${pad2(prevM)}-${prevY}`],
      ["020045147704", "Sunita Devi", "2000", "32", `15-${pad2(nextM)}-${nextY}`],
      ["020045158832", "Vikram Singh", "5000", "45", `${pad2(new Date(advY, advM, 0).getDate())}-${pad2(advM)}-${advY}`],
      ["020045169910", "Kavita Nair", "1000", "60", `${pad2(prevLast)}-${pad2(prevM)}-${prevY}`],
    ];

    const colX = [36, 130, 275, 355, 445];
    let stream = "BT\n/F1 10 Tf\n";
    let yPos = 760;
    stream += `1 0 0 1 36 ${yPos} Tm\n(RD Installment Schedule Export) Tj\n`;
    yPos -= 24;

    for (let r = 0; r < rows.length; r++) {
      for (let c = 0; c < rows[r].length; c++) {
        const txt = rows[r][c].replace(/[()\\]/g, "\\$&");
        stream += `1 0 0 1 ${colX[c]} ${yPos} Tm\n(${txt}) Tj\n`;
      }
      yPos -= 18;
    }
    stream += "ET\n";

    const objects = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
      `4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`,
      "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ];

    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    for (const obj of objects) {
      offsets.push(pdf.length);
      pdf += obj;
    }
    const xrefPos = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

    return new Blob([pdf], { type: "application/pdf" });
  }

  // --- Paid Installments Lot / Receipt Update Parser ---
  const PAID_COLUMN_ALIASES = {
    account_no: ["rd account number", "rd account no", "account number", "account no", "a/c no"],
    account_name: ["account name"],
    denomination: ["rd denomination", "denomination"],
    total_deposit: ["rd total deposit", "total deposit amount", "deposit amount", "amount paid"],
    installments: ["no of installments", "no of installm", "installments", "no. of installments"],
    rebate: ["rebate"],
    default_fee: ["default fee", "default"],
    aslaas_no: ["aslaas number", "aslaas no", "aslaas"],
    status: ["status"],
    payment_date: ["last created date", "created date", "payment date", "date & time"],
  };

  function matchPaidColRole(headerText) {
    const low = String(headerText || "").toLowerCase().replace(/\s+/g, " ").trim();
    for (const [role, aliases] of Object.entries(PAID_COLUMN_ALIASES)) {
      if (aliases.some((a) => low.includes(a))) return role;
    }
    return null;
  }

  function cleanWrappedDate(text) {
    const norm = String(text || "").replace(/-\s+/g, "-").replace(/\s+/g, " ").trim();
    const m = norm.match(
      /(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[-\s/.][A-Za-z]{3,9}[-\s/.]\d{2,4})/
    );
    return m ? global.RDEngine.parseDateFlexible(m[1]) : null;
  }

  function buildPaidUpdateFromCols(colVals) {
    const joinTight = (role) =>
      (colVals[role] || [])
        .slice()
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((s) => s.text.replace(/\s+/g, ""))
        .join("")
        .trim();
    const joinSpaced = (role) =>
      (colVals[role] || [])
        .slice()
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((s) => s.text.trim())
        .filter(Boolean)
        .join(" ")
        .trim();

    let accountNo = joinTight("account_no").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (!/\d{6,}/.test(accountNo)) return null;

    const accountName = joinSpaced("account_name");
    const denomStr = joinSpaced("denomination").replace(/\s*(?:cr\.?|dr\.?)(?=\s|$)/gi, "");
    const totalStr = joinSpaced("total_deposit").replace(/\s*(?:cr\.?|dr\.?)(?=\s|$)/gi, "");
    const instStr = joinSpaced("installments");
    const rebateStr = joinSpaced("rebate");
    const defaultStr = joinSpaced("default_fee");
    const aslaasNo = joinTight("aslaas_no");
    const statusRaw = joinSpaced("status") || "Success";
    const dateRaw = joinSpaced("payment_date");

    let denomination = global.RDEngine.parseAmount(denomStr);
    let totalDeposit = global.RDEngine.parseAmount(totalStr);
    if (denomination <= 0 && totalDeposit > 0) denomination = totalDeposit;
    if (totalDeposit <= 0 && denomination > 0) totalDeposit = denomination;

    const instM = instStr.match(/\d+/);
    const installmentsPaid = instM ? Math.max(1, Number(instM[0])) : 1;

    return {
      account_no: accountNo,
      account_name: accountName || accountNo,
      denomination,
      total_deposit: totalDeposit,
      installments_paid: installmentsPaid,
      rebate: rebateStr ? global.RDEngine.parseAmount(rebateStr) : 0,
      default_fee: defaultStr ? global.RDEngine.parseAmount(defaultStr) : 0,
      aslaas_no: aslaasNo,
      status: statusRaw,
      is_success: !/fail|reject/i.test(statusRaw),
      payment_date: cleanWrappedDate(dateRaw),
    };
  }

  function detectPaidColumnsFromSpans(pageSpans) {
    const sorted = pageSpans.slice().sort((a, b) => a.y - b.y || a.x - b.x);
    for (const sp of sorted) {
      const low = sp.text.toLowerCase();
      if (!low.includes("account") && !low.includes("denomination")) continue;
      const band = sorted.filter((s) => s.y >= sp.y - 15 && s.y <= sp.y + 35);
      band.sort((a, b) => a.x - b.x || a.y - b.y);
      const clusters = [];
      for (const b of band) {
        if (!clusters.length || b.x - clusters[clusters.length - 1][0].x > 20) {
          clusters.push([b]);
        } else {
          clusters[clusters.length - 1].push(b);
        }
      }
      const cols = [];
      let maxY = sp.y;
      for (const cl of clusters) {
        cl.sort((a, b) => a.y - b.y || a.x - b.x);
        const combined = cl.map((s) => s.text).join(" ").replace(/installm\s+ents/gi, "installments");
        const role = matchPaidColRole(combined);
        if (role) {
          cols.push({ x: Math.min(...cl.map((s) => s.x)), role });
          maxY = Math.max(maxY, ...cl.map((s) => s.y));
        }
      }
      const roles = new Set(cols.map((c) => c.role));
      if (roles.has("account_no") && (roles.has("denomination") || roles.has("total_deposit")) && cols.length >= 4) {
        cols.sort((a, b) => a.x - b.x);
        return { headerBottomY: maxY, cols };
      }
    }
    return null;
  }

  function parsePaidSpansWithColumns(pageLists) {
    const updates = [];
    const rawPreview = [];
    let lastCols = null;

    for (const pSpans of pageLists) {
      const detected = detectPaidColumnsFromSpans(pSpans);
      let cols, bodySpans;
      if (detected) {
        cols = detected.cols;
        lastCols = cols;
        bodySpans = pSpans.filter((s) => s.y > detected.headerBottomY + 2);
      } else if (lastCols) {
        cols = lastCols;
        bodySpans = pSpans;
      } else {
        continue;
      }

      const acctCol = cols.find((c) => c.role === "account_no") || cols[0];
      const bucketed = [];
      for (const s of bodySpans) {
        if (s.x < acctCol.x - 8) continue;
        let bestRole = cols[0].role;
        for (const c of cols) {
          if (s.x >= c.x - 8) bestRole = c.role;
          else break;
        }
        bucketed.push({ ...s, role: bestRole });
      }

      const anchorCandidates = bucketed
        .filter(
          (s) =>
            (s.role === "status" && /^(success|failed|pending)$/i.test(s.text)) ||
            (s.role === "denomination" && /\d/.test(s.text))
        )
        .map((s) => s.y)
        .sort((a, b) => a - b);

      const anchors = [];
      for (const ay of anchorCandidates) {
        if (!anchors.length || Math.abs(ay - anchors[anchors.length - 1]) > 18) {
          anchors.push(ay);
        }
      }
      if (!anchors.length) continue;

      const groups = anchors.map(() => ({}));
      for (const s of bucketed) {
        const low = s.text.toLowerCase();
        if (low.startsWith("http://") || low.startsWith("https://") || low.includes("dopagent")) continue;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < anchors.length; i++) {
          const d = Math.abs(s.y - anchors[i]);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        if (bestDist <= 26) {
          if (!groups[bestIdx][s.role]) groups[bestIdx][s.role] = [];
          groups[bestIdx][s.role].push(s);
        }
      }

      for (const g of groups) {
        const rec = buildPaidUpdateFromCols(g);
        if (rec) {
          updates.push(rec);
          if (rawPreview.length < 25) {
            rawPreview.push(
              `${rec.account_no} | ${rec.account_name} | ${rec.denomination} | ${rec.installments_paid} | ${rec.aslaas_no} | ${rec.status} | ${rec.payment_date || ""}`
            );
          }
        }
      }
    }

    return { updates, total_rows_scanned: updates.length, raw_preview: rawPreview };
  }

  function parsePaidUpdatesFromText(text) {
    let repaired = String(text || "");
    repaired = repaired.replace(/(\b\d{9,11})\r?\n(\d{1,3}\b)/g, "$1$2");
    repaired = repaired.replace(/(\d{1,2}-[A-Za-z]{3,9}-)\r?\n(\d{4}\b)/g, "$1$2");

    const lines = repaired.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return { updates: [], total_rows_scanned: 0, raw_preview: [] };

    const sample = lines.slice(0, 5).join("\n");
    const nonThousandCommas = lines
      .slice(0, 5)
      .reduce((acc, ln) => acc + (ln.match(/,(?!\d{2,3}(?:\D|$))/g) || []).length, 0);
    const hasTabOrWide = sample.includes("\t") || /\s{2,}|\s*\|\s*/.test(sample);
    const isCsv = nonThousandCommas >= 3 || (!hasTabOrWide && (lines[0].match(/,/g) || []).length >= 3);

    const rows = lines.map((line) => {
      if (isCsv) {
        const cells = [];
        let cur = "";
        let inQ = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') inQ = !inQ;
          else if (ch === "," && !inQ) { cells.push(cur.trim()); cur = ""; }
          else cur += ch;
        }
        cells.push(cur.trim());
        return cells;
      }
      return line.split(/\t+|\s{2,}|\s*\|\s*/);
    });

    let headerMap = null;
    const updates = [];

    for (const row of rows) {
      const cells = row.map((c) => String(c || "").trim());
      const low = cells.join(" ").toLowerCase();
      if (!low) continue;

      if (low.includes("account") && (low.includes("denomination") || low.includes("deposit") || low.includes("installment"))) {
        const cand = {};
        cells.forEach((c, idx) => {
          const r = matchPaidColRole(c);
          if (r) cand[idx] = r;
        });
        if (Object.values(cand).includes("account_no")) {
          headerMap = cand;
          continue;
        }
      }

      if (headerMap) {
        const colVals = {};
        for (const [idxStr, role] of Object.entries(headerMap)) {
          const idx = Number(idxStr);
          if (cells[idx]) {
            colVals[role] = [{ x: idx, y: 0, text: cells[idx] }];
          }
        }
        const rec = buildPaidUpdateFromCols(colVals);
        if (rec) {
          updates.push(rec);
          continue;
        }
      }

      const cleaned = coalesceTokens(cells);
      let acctIdx = cleaned.findIndex((t) => /^\d{9,16}$/.test(t));
      if (acctIdx < 0) acctIdx = cleaned.findIndex((t) => /^\d{6,16}$/.test(t));
      if (acctIdx < 0 || acctIdx + 3 >= cleaned.length) continue;

      const accountNo = cleaned[acctIdx];
      let denomIdx = -1;
      for (let i = acctIdx + 1; i < cleaned.length; i++) {
        if (/\d/.test(cleaned[i]) && !/[A-Za-z]{3,}/.test(cleaned[i])) {
          if (global.RDEngine.parseAmount(cleaned[i]) >= 10) {
            denomIdx = i;
            break;
          }
        }
      }
      if (denomIdx < 0) continue;

      const accountName = cleaned.slice(acctIdx + 1, denomIdx).join(" ").trim() || accountNo;
      const denomination = global.RDEngine.parseAmount(cleaned[denomIdx]);
      let totalDeposit = denomination;
      let installmentsPaid = 1;
      let nextIdx = denomIdx + 1;
      if (nextIdx < cleaned.length && /\d/.test(cleaned[nextIdx])) {
        const candTot = global.RDEngine.parseAmount(cleaned[nextIdx]);
        if (candTot >= denomination) {
          totalDeposit = candTot;
          nextIdx++;
        }
      }
      if (nextIdx < cleaned.length && /^\d{1,2}$/.test(cleaned[nextIdx])) {
        installmentsPaid = Math.max(1, Number(cleaned[nextIdx]));
      }

      let aslaasNo = "";
      let statusRaw = "Success";
      for (const tok of cleaned.slice(nextIdx)) {
        if (!aslaasNo && /^[A-Z]{2,5}\d{4,10}$/i.test(tok)) aslaasNo = tok;
        if (/^(success|failed|pending|rejected)$/i.test(tok)) statusRaw = tok;
      }

      let payDate = null;
      for (let i = cleaned.length - 1; i >= 0; i--) {
        const dt = cleanWrappedDate(cleaned[i]);
        if (dt) { payDate = dt; break; }
      }

      updates.push({
        account_no: accountNo,
        account_name: accountName,
        denomination,
        total_deposit: totalDeposit,
        installments_paid: installmentsPaid,
        rebate: 0,
        default_fee: 0,
        aslaas_no: aslaasNo,
        status: statusRaw,
        is_success: !/fail|reject/i.test(statusRaw),
        payment_date: payDate,
      });
    }

    return {
      updates,
      total_rows_scanned: rows.length,
      raw_preview: rows.slice(0, 25).map((r) => r.join(" | ")),
    };
  }

  async function parsePaidUpdatesFromPdfClientSide(arrayBuffer) {
    try {
      const pdfjsLib = await loadPdfJs();
      if (pdfjsLib) {
        const doc = await pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;
        const pageLists = [];
        for (let p = 1; p <= doc.numPages; p++) {
          const page = await doc.getPage(p);
          const vp = page.getViewport({ scale: 1.0 });
          const content = await page.getTextContent();
          const spans = content.items
            .filter((it) => it.str && it.str.trim())
            .map((it) => ({
              x: it.transform[4],
              y: vp.height - it.transform[5],
              text: it.str.trim(),
            }));
          pageLists.push(spans);
        }
        const res = parsePaidSpansWithColumns(pageLists);
        if (res.updates.length > 0) {
          res.extractor_used = "pdfjs-browser";
          return res;
        }
      }
    } catch (_) {
      // Fallback to pure JS
    }

    const base = await parsePdfClientSide(arrayBuffer);
    const textRes = parsePaidUpdatesFromText((base.raw_preview || []).join("\n"));
    textRes.extractor_used = base.extractor_used;
    return textRes;
  }

  global.RDPdfParser = {
    parseTextTable,
    parsePdfClientSide,
    generateSamplePdfBlob,
    parsePaidUpdatesFromText,
    parsePaidUpdatesFromPdfClientSide,
  };
})(window);
