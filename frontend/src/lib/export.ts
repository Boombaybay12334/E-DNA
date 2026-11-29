import type { AsvView } from './derive';
import type { Report } from '../types';

function download(filename: string, content: string | Blob, type: string) {
  const blob = typeof content === 'string' ? new Blob([content], { type }) : content;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function exportCsv(rows: AsvView[], ranks: string[], sampleId: string) {
  const header = [
    'asv_id', 'reads', 'reads_pct', 'deepest_rank', ...ranks.map((r) => r.toLowerCase()),
    'confidence_at_deepest', 'confidence_band', 'best_identity', 'best_coverage', 'divergence_band',
    'possibly_unrepresented', 'top_hit_accession', 'top_hit_taxon', 'flags', 'reasons',
  ];
  const lines = rows.map((v) => [
    v.asv.id, v.asv.reads, v.readsPct.toFixed(4), v.deepestRank,
    ...ranks.map((_, k) => v.lineage[k] ?? ''),
    v.confidence.toFixed(2), v.band, v.bestIdentity, v.bestCoverage, v.divergence,
    v.possiblyUnrepresented ? 'yes' : 'no',
    v.asv.topHits[0]?.accession ?? '', v.asv.topHits[0]?.taxon ?? '',
    v.asv.flags.join(';'), v.asv.reasons.map((r) => r.code).join(';'),
  ].map(csvCell).join(','));
  download(`${sampleId}_asvs.csv`, [header.join(','), ...lines].join('\n'), 'text/csv');
}

export function toFasta(v: AsvView) {
  const header = `>${v.asv.id} reads=${v.asv.reads} deepest=${v.deepestRank} taxon=${v.name.replace(/\s/g, '_')}`;
  return `${header}\n${v.asv.sequence.match(/.{1,60}/g)?.join('\n') ?? ''}`;
}

export function exportFasta(rows: AsvView[], sampleId: string) {
  download(`${sampleId}_asvs.fasta`, rows.map(toFasta).join('\n') + '\n', 'text/plain');
}

/**
 * Exports data to BIOM 2.1 JSON-compatible contingency table format.
 */
export function exportBiom(report: Report) {
  const sampleId = report.sample.sampleId;
  const asvs = report.asvs;

  const rows = asvs.map((asv) => ({
    id: asv.id,
    metadata: {
      taxonomy: asv.calls.filter((c) => c.name).map((c) => c.name),
      confidence: asv.calls.map((c) => c.confidence),
      guild: asv.guild ?? 'Unassigned',
      flags: asv.flags,
    },
  }));

  const sampleMeta: Record<string, unknown> = {
    project: report.sample.project,
    sampleType: report.sample.sampleType,
    latitude: report.sample.latitude,
    longitude: report.sample.longitude,
    locality: report.sample.locality,
    collectedAt: report.sample.collectedAt,
  };
  report.sample.details.forEach((d) => {
    sampleMeta[d.label] = d.value;
  });
  report.sample.parameters.forEach((p) => {
    sampleMeta[p.label] = p.value;
  });

  const columns = [{ id: sampleId, metadata: sampleMeta }];

  const data: [number, number, number][] = [];
  asvs.forEach((asv, rIdx) => {
    if (asv.reads > 0) {
      data.push([rIdx, 0, asv.reads]);
    }
  });

  const biom = {
    id: `BIOM_${sampleId}_${Date.now()}`,
    format: 'Biological Observation Matrix 2.1.0',
    format_url: 'http://biom-format.org',
    type: 'OTU table',
    generated_by: `eDNA Analytics Frontend (${report.methods.pipelineVersion})`,
    date: new Date().toISOString(),
    rows,
    columns,
    matrix_type: 'sparse',
    matrix_element_type: 'int',
    shape: [rows.length, columns.length],
    data,
  };

  download(`${sampleId}.biom.json`, JSON.stringify(biom, null, 2), 'application/json');
}

/**
 * Pure TypeScript ZIP creator (PKZip format) with zero external runtime dependencies.
 * Creates uncompressed (stored, method 0) valid .zip files for Darwin Core Archive.
 */
function createZip(files: { name: string; content: string }[]): Blob {
  const enc = new TextEncoder();
  const fileEntries: {
    nameBytes: Uint8Array;
    contentBytes: Uint8Array;
    crc: number;
    offset: number;
  }[] = [];

  // CRC-32 calculation table
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c;
  }

  const calcCrc = (bytes: Uint8Array) => {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  let offset = 0;
  const parts: Uint8Array[] = [];

  // Local file headers + data
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const contentBytes = enc.encode(f.content);
    const crc = calcCrc(contentBytes);

    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true); // Local file header signature
    view.setUint16(4, 20, true); // Version needed to extract
    view.setUint16(6, 0, true); // General purpose bit flag
    view.setUint16(8, 0, true); // Compression method (0 = Stored)
    view.setUint16(10, 0, true); // File mod time
    view.setUint16(12, 0, true); // File mod date
    view.setUint32(14, crc, true); // CRC-32
    view.setUint32(18, contentBytes.length, true); // Compressed size
    view.setUint32(22, contentBytes.length, true); // Uncompressed size
    view.setUint16(26, nameBytes.length, true); // File name length
    view.setUint16(28, 0, true); // Extra field length
    header.set(nameBytes, 30);

    fileEntries.push({ nameBytes, contentBytes, crc, offset });
    parts.push(header);
    parts.push(contentBytes);
    offset += header.length + contentBytes.length;
  }

  // Central directory
  const cdOffset = offset;
  let cdSize = 0;

  for (const entry of fileEntries) {
    const cdHeader = new Uint8Array(46 + entry.nameBytes.length);
    const view = new DataView(cdHeader.buffer);
    view.setUint32(0, 0x02014b50, true); // Central file header signature
    view.setUint16(4, 20, true); // Version made by
    view.setUint16(6, 20, true); // Version needed to extract
    view.setUint16(8, 0, true); // Bit flag
    view.setUint16(10, 0, true); // Compression method
    view.setUint16(12, 0, true); // Mod time
    view.setUint16(14, 0, true); // Mod date
    view.setUint32(16, entry.crc, true); // CRC-32
    view.setUint32(20, entry.contentBytes.length, true); // Compressed size
    view.setUint32(24, entry.contentBytes.length, true); // Uncompressed size
    view.setUint16(28, entry.nameBytes.length, true); // File name length
    view.setUint16(30, 0, true); // Extra field length
    view.setUint16(32, 0, true); // File comment length
    view.setUint16(34, 0, true); // Disk number start
    view.setUint16(36, 0, true); // Internal file attributes
    view.setUint32(38, 0, true); // External file attributes
    view.setUint32(42, entry.offset, true); // Relative offset of local header
    cdHeader.set(entry.nameBytes, 46);

    parts.push(cdHeader);
    cdSize += cdHeader.length;
  }

  // End of central directory record (EOCD)
  const eocd = new Uint8Array(22);
  const viewEocd = new DataView(eocd.buffer);
  viewEocd.setUint32(0, 0x06054b50, true); // EOCD signature
  viewEocd.setUint16(4, 0, true); // Number of this disk
  viewEocd.setUint16(6, 0, true); // Disk where central directory starts
  viewEocd.setUint16(8, fileEntries.length, true); // Number of central directory records on this disk
  viewEocd.setUint16(10, fileEntries.length, true); // Total number of central directory records
  viewEocd.setUint32(12, cdSize, true); // Size of central directory
  viewEocd.setUint32(16, cdOffset, true); // Offset of start of central directory
  viewEocd.setUint16(20, 0, true); // Comment length
  parts.push(eocd);

  // Combine into a single Uint8Array to ensure standard ArrayBuffer backing for BlobPart
  const totalLength = parts.reduce((acc, p) => acc + p.length, 0);
  const fullBytes = new Uint8Array(totalLength);
  let cur = 0;
  for (const p of parts) {
    fullBytes.set(p, cur);
    cur += p.length;
  }

  return new Blob([fullBytes.buffer as ArrayBuffer], { type: 'application/zip' });
}

/**
 * Exports data to a standard Darwin Core Archive (.zip) containing event.txt, occurrence.txt, and meta.xml.
 */
export function exportDarwinCore(report: Report) {
  const sample = report.sample;
  const methods = report.methods;
  const asvs = report.asvs;
  const eventId = `EVENT_${sample.sampleId}`;

  // 1. event.txt
  const eventHeaders = [
    'eventID', 'datasetName', 'samplingProtocol', 'eventDate',
    'decimalLatitude', 'decimalLongitude', 'locality', 'countryCode',
  ];
  const eventRow = [
    eventId,
    sample.project,
    `eDNA Amplicon Sequencing (${methods.marker})`,
    sample.collectedAt,
    String(sample.latitude),
    String(sample.longitude),
    sample.locality,
    'XX',
  ];
  const eventTsv = `${eventHeaders.join('\t')}\n${eventRow.join('\t')}\n`;

  // 2. occurrence.txt
  const occHeaders = [
    'occurrenceID', 'eventID', 'basisOfRecord', 'organismQuantity',
    'organismQuantityType', 'scientificName', 'taxonRank', 'kingdom',
    'phylum', 'class', 'order', 'family', 'genus', 'identificationRemarks',
    'DNA_sequence',
  ];
  const occRows = asvs.map((asv) => {
    const calls = asv.calls;
    const lineageMap = new Map(calls.map((c) => [c.rank.toLowerCase(), c.name]));
    let deepestCall = calls[calls.length - 1];
    for (let i = calls.length - 1; i >= 0; i--) {
      if (calls[i].confidence >= methods.supportCutoff) {
        deepestCall = calls[i];
        break;
      }
    }

    const occId = `OCC_${sample.sampleId}_${asv.id}`;
    const remarks = `Guild=${asv.guild ?? 'Unassigned'};Flags=${asv.flags.join(';')}`;

    return [
      occId,
      eventId,
      'MaterialSample',
      String(asv.reads),
      'DNA sequence reads',
      deepestCall?.name ?? 'Unassigned',
      deepestCall?.rank ?? 'unranked',
      lineageMap.get('kingdom') ?? '',
      lineageMap.get('phylum') ?? '',
      lineageMap.get('class') ?? '',
      lineageMap.get('order') ?? '',
      lineageMap.get('family') ?? '',
      lineageMap.get('genus') ?? '',
      remarks,
      asv.sequence,
    ].join('\t');
  });
  const occTsv = `${occHeaders.join('\t')}\n${occRows.join('\n')}\n`;

  // 3. meta.xml
  const metaXml = `<?xml version="1.0" encoding="UTF-8"?>
<archive xmlns="http://rs.tdwg.org/dwc/text/" metadata="metadata.xml">
  <core encoding="UTF-8" linesTerminatedBy="\\n" fieldsTerminatedBy="\\t" fieldsEnclosedBy="" ignoreHeaderLines="1" rowType="http://rs.tdwg.org/dwc/terms/Event">
    <files>
      <location>event.txt</location>
    </files>
    <id index="0" />
    <field index="0" term="http://rs.tdwg.org/dwc/terms/eventID" />
    <field index="1" term="http://rs.tdwg.org/dwc/terms/datasetName" />
    <field index="2" term="http://rs.tdwg.org/dwc/terms/samplingProtocol" />
    <field index="3" term="http://rs.tdwg.org/dwc/terms/eventDate" />
    <field index="4" term="http://rs.tdwg.org/dwc/terms/decimalLatitude" />
    <field index="5" term="http://rs.tdwg.org/dwc/terms/decimalLongitude" />
    <field index="6" term="http://rs.tdwg.org/dwc/terms/locality" />
    <field index="7" term="http://rs.tdwg.org/dwc/terms/countryCode" />
  </core>
  <extension encoding="UTF-8" linesTerminatedBy="\\n" fieldsTerminatedBy="\\t" fieldsEnclosedBy="" ignoreHeaderLines="1" rowType="http://rs.tdwg.org/dwc/terms/Occurrence">
    <files>
      <location>occurrence.txt</location>
    </files>
    <coreid index="1" />
    <field index="0" term="http://rs.tdwg.org/dwc/terms/occurrenceID" />
    <field index="1" term="http://rs.tdwg.org/dwc/terms/eventID" />
    <field index="2" term="http://rs.tdwg.org/dwc/terms/basisOfRecord" />
    <field index="3" term="http://rs.tdwg.org/dwc/terms/organismQuantity" />
    <field index="4" term="http://rs.tdwg.org/dwc/terms/organismQuantityType" />
    <field index="5" term="http://rs.tdwg.org/dwc/terms/scientificName" />
    <field index="6" term="http://rs.tdwg.org/dwc/terms/taxonRank" />
    <field index="7" term="http://rs.tdwg.org/dwc/terms/kingdom" />
    <field index="8" term="http://rs.tdwg.org/dwc/terms/phylum" />
    <field index="9" term="http://rs.tdwg.org/dwc/terms/class" />
    <field index="10" term="http://rs.tdwg.org/dwc/terms/order" />
    <field index="11" term="http://rs.tdwg.org/dwc/terms/family" />
    <field index="12" term="http://rs.tdwg.org/dwc/terms/genus" />
    <field index="13" term="http://rs.tdwg.org/dwc/terms/identificationRemarks" />
    <field index="14" term="http://rs.tdwg.org/dwc/terms/DNA_sequence" />
  </extension>
</archive>
`;

  const zipBlob = createZip([
    { name: 'event.txt', content: eventTsv },
    { name: 'occurrence.txt', content: occTsv },
    { name: 'meta.xml', content: metaXml },
  ]);

  download(`${sample.sampleId}_dwca.zip`, zipBlob, 'application/zip');
}

