// XML TISS pode vir declarado como UTF-8 ou ISO-8859-1 (Latin1), dependendo do
// software que gerou o lote. Ler tudo como ISO-8859-1 corrompe acentuação de
// lotes UTF-8 (ex: "é" vira "Ã©"). Aqui lemos o prólogo do XML (que é ASCII puro
// nos dois encodings) pra descobrir o encoding declarado antes de decodificar
// o arquivo inteiro com o TextDecoder correto.
export function detectXmlEncoding(buffer) {
    // O prólogo <?xml ...?> está sempre nos primeiros bytes e é ASCII-safe
    // em ambos os encodings, então dá pra ler com ASCII/latin1 sem risco.
    const prologueBytes = buffer.slice(0, 200);
    const prologueText = new TextDecoder("iso-8859-1").decode(prologueBytes);
    const match = prologueText.match(/encoding=["']([^"']+)["']/i);
    const declared = match ? match[1].toLowerCase() : null;

    if (declared && (declared.includes('utf-8') || declared === 'utf8')) {
        return 'utf-8';
    }
    if (declared && (declared.includes('8859-1') || declared.includes('latin1') || declared.includes('latin-1'))) {
        return 'iso-8859-1';
    }
    // Sem declaração explícita: tenta decodificar como UTF-8 estrito; se os
    // bytes não formarem UTF-8 válido, TextDecoder com fatal:true lança erro
    // e caímos para ISO-8859-1, que aceita qualquer sequência de bytes.
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        return 'utf-8';
    } catch {
        return 'iso-8859-1';
    }
}

// Limite defensivo contra "zip bombs": um arquivo pequeno no disco pode
// descomprimir para gigabytes e travar a aba. 100MB cobre lotes TISS reais
// com folga; ajuste aqui se algum dia houver um caso legítimo maior.
const MAX_ZIP_SIZE_BYTES = 100 * 1024 * 1024;

// Reescreve o texto do XML no MESMO encoding em que ele entrou. Antes o export
// sempre gravava UTF-8 (Blob/JSZip com string), mas o prólogo continuava
// dizendo ISO-8859-1: o WEBIN lia os bytes UTF-8 como Latin1 e cada acento
// virava "Ã§" etc. A cada nova rodada (importar o arquivo baixado e exportar
// de novo) a sujeira dobrava.
export function encodeXml(text, encoding) {
    if (encoding !== 'iso-8859-1') {
        return new TextEncoder().encode(text);
    }
    const bytes = [];
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp < 256) {
            bytes.push(cp);
        } else {
            // Fora do Latin1: referência numérica de caractere (XML válido)
            for (const c of '&#' + cp + ';') bytes.push(c.charCodeAt(0));
        }
    }
    return new Uint8Array(bytes);
}

// Bytes 0x80-0x9F do Windows-1252 (o "ISO-8859-1" dos navegadores é, na prática,
// Windows-1252): é por isso que a sujeira aparece com €, ‚, „, ƒ etc.
const CP1252_REVERSO = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86,
    0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C,
    0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95,
    0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B,
    0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
};

// Desfaz acentuação corrompida ("ÃƒÆ’Ã‚Â¢" -> "â"), camada por camada, linha a
// linha. Só aceita a reversão se os bytes formarem UTF-8 válido, então texto
// legítimo ("ação", "Ã" solto) nunca é alterado.
export function repararMojibakeLinha(linha) {
    let atual = linha;
    for (let i = 0; i < 8; i++) {
        if (!/[\u00C2-\u00F4]/.test(atual)) break;
        const bytes = [];
        let ok = true;
        for (const ch of atual) {
            const cp = ch.codePointAt(0);
            const b = cp < 256 ? cp : CP1252_REVERSO[cp];
            if (b === undefined) { ok = false; break; }
            bytes.push(b);
        }
        if (!ok) break;
        let dec;
        try { dec = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); }
        catch { break; }
        if (dec === atual) break;
        atual = dec;
    }
    return atual;
}

export function repararMojibake(texto) {
    let linhasReparadas = 0;
    const partes = texto.split(/(\r\n|\r|\n)/);
    for (let i = 0; i < partes.length; i += 2) {
        if (!/[^\x00-\x7f]/.test(partes[i])) continue;
        const nova = repararMojibakeLinha(partes[i]);
        if (nova !== partes[i]) { partes[i] = nova; linhasReparadas++; }
    }
    return { texto: partes.join(''), linhasReparadas };
}

// Decide como DECODIFICAR (encoding) e como REGRAVAR (encodingExport).
// Caso crítico: prólogo diz ISO-8859-1 mas os bytes são UTF-8 válido com
// acentos (arquivo já regravado errado por uma versão antiga do validador).
// Decodificar como Latin1 aí empilha mais uma camada de sujeira.
export function analisarEncoding(buffer) {
    const declarado = detectXmlEncoding(buffer);
    if (declarado === 'iso-8859-1' && buffer.some(b => b > 127)) {
        try {
            new TextDecoder('utf-8', { fatal: true }).decode(buffer);
            return { encoding: 'utf-8', encodingExport: 'iso-8859-1', rotuladoErrado: true };
        } catch { /* Latin1 de verdade */ }
    }
    return { encoding: declarado, encodingExport: declarado, rotuladoErrado: false };
}

export function decodificarXml(buffer) {
    const { encoding, encodingExport, rotuladoErrado } = analisarEncoding(buffer);
    const bruto = new TextDecoder(encoding).decode(buffer);
    const { texto, linhasReparadas } = repararMojibake(bruto);
    return { xmlRawText: texto, encoding, encodingExport, rotuladoErrado, linhasReparadas };
}

export async function loadZipFile(file) {
    if (file.size > MAX_ZIP_SIZE_BYTES) {
        const limitMB = (MAX_ZIP_SIZE_BYTES / 1024 / 1024).toFixed(0);
        const fileMB = (file.size / 1024 / 1024).toFixed(1);
        throw new Error(`Arquivo muito grande (${fileMB}MB). O limite é de ${limitMB}MB.`);
    }

    const zip = new JSZip();
    const zipContent = await zip.loadAsync(file);

    let xmlFileName = Object.keys(zipContent.files).find(name => name.toLowerCase().endsWith('.xml'));

    if (!xmlFileName) {
        throw new Error('Nenhum arquivo XML encontrado dentro do ZIP.');
    }

    const buffer = await zipContent.files[xmlFileName].async("uint8array");
    return { xmlFileName, ...decodificarXml(buffer) };
}

export async function loadXmlFile(file) {
    if (file.size > MAX_ZIP_SIZE_BYTES) {
        const limitMB = (MAX_ZIP_SIZE_BYTES / 1024 / 1024).toFixed(0);
        const fileMB = (file.size / 1024 / 1024).toFixed(1);
        throw new Error(`Arquivo muito grande (${fileMB}MB). O limite é de ${limitMB}MB.`);
    }

    const buffer = new Uint8Array(await file.arrayBuffer());
    return { xmlFileName: file.name, ...decodificarXml(buffer) };
}

export async function generateZipBlob(xmlFilename, xmlContent) {
    const zip = new JSZip();
    zip.file(xmlFilename, xmlContent); // xmlContent: Uint8Array já codificado
    return await zip.generateAsync({ type: "blob" });
}