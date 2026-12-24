import json
import os
import zipfile
from datetime import datetime, timezone
from typing import Dict, Any


def export_biom_21(report_data: Dict[str, Any], output_path: str) -> str:
    """
    Exports report ASVs and sample metadata to BIOM 2.1 JSON-compatible contingency table format.
    Format spec: https://biom-format.org/documentation/format_versions/biom-2.1.html
    """
    sample_id = report_data['sample']['sampleId']
    asvs = report_data.get('asvs', [])
    ranks = report_data['methods']['ranks']

    # BIOM rows: ASVs
    rows = []
    for asv in asvs:
        calls = asv.get('calls', [])
        taxonomy_lineage = [c['name'] for c in calls if c.get('name')]
        rows.append({
            'id': asv['id'],
            'metadata': {
                'taxonomy': taxonomy_lineage,
                'confidence': [c.get('confidence', 0.0) for c in calls],
                'guild': asv.get('guild', 'Unassigned'),
                'flags': asv.get('flags', [])
            }
        })

    # BIOM columns: Sample
    sample_meta = {
        'project': report_data['sample'].get('project', ''),
        'sampleType': report_data['sample'].get('sampleType', ''),
        'latitude': report_data['sample'].get('latitude', 0.0),
        'longitude': report_data['sample'].get('longitude', 0.0),
        'locality': report_data['sample'].get('locality', ''),
        'collectedAt': report_data['sample'].get('collectedAt', '')
    }
    for item in report_data['sample'].get('details', []):
        sample_meta[item['label']] = item['value']
    for item in report_data['sample'].get('parameters', []):
        sample_meta[item['label']] = item['value']

    columns = [{
        'id': sample_id,
        'metadata': sample_meta
    }]

    # Sparse data entries: [[row_idx, col_idx, value], ...]
    data = []
    for r_idx, asv in enumerate(asvs):
        reads = asv.get('reads', 0)
        if reads > 0:
            data.append([r_idx, 0, reads])

    biom_payload = {
        'id': f"BIOM_{sample_id}_{int(datetime.now(timezone.utc).timestamp())}",
        'format': 'Biological Observation Matrix 2.1.0',
        'format_url': 'http://biom-format.org',
        'type': 'OTU table',
        'generated_by': f"eDNA Analytics ({report_data['methods'].get('pipelineVersion', '1.0.0')})",
        'date': datetime.now(timezone.utc).isoformat(),
        'rows': rows,
        'columns': columns,
        'matrix_type': 'sparse',
        'matrix_element_type': 'int',
        'shape': [len(rows), len(columns)],
        'data': data
    }

    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump(biom_payload, f, indent=2)

    return output_path


def export_darwin_core_archive(report_data: Dict[str, Any], output_zip_path: str) -> str:
    """
    Exports report occurrences to a standardized Darwin Core Archive (DwC-A) .zip file
    comprising event.txt, occurrence.txt, and meta.xml compliant with GBIF standards.
    """
    sample = report_data['sample']
    methods = report_data['methods']
    asvs = report_data.get('asvs', [])
    ranks = methods['ranks']

    event_id = f"EVENT_{sample['sampleId']}"
    event_date = sample.get('collectedAt', datetime.now(timezone.utc).isoformat())

    # 1. event.txt (Core)
    event_headers = [
        'eventID', 'datasetName', 'samplingProtocol', 'eventDate',
        'decimalLatitude', 'decimalLongitude', 'locality', 'countryCode'
    ]
    event_row = [
        event_id,
        sample.get('project', 'eDNA Biodiversity Assessment'),
        f"eDNA Amplicon Sequencing ({methods.get('marker', 'Marker')})",
        event_date,
        str(sample.get('latitude', '')),
        str(sample.get('longitude', '')),
        sample.get('locality', 'Sampling Site'),
        'XX'
    ]
    event_tsv = '\t'.join(event_headers) + '\n' + '\t'.join(event_row) + '\n'

    # 2. occurrence.txt (Extension)
    occ_headers = [
        'occurrenceID', 'eventID', 'basisOfRecord', 'organismQuantity',
        'organismQuantityType', 'scientificName', 'taxonRank', 'kingdom',
        'phylum', 'class', 'order', 'family', 'genus', 'identificationRemarks',
        'DNA_sequence'
    ]
    occ_rows = []
    for asv in asvs:
        calls = asv.get('calls', [])
        lineage_dict = {c['rank'].lower(): c['name'] for c in calls if c.get('name')}
        
        deepest_call = calls[-1] if calls else {'name': 'Unresolved', 'rank': 'unranked'}
        for c in reversed(calls):
            if c.get('confidence', 0.0) >= methods.get('supportCutoff', 0.70):
                deepest_call = c
                break

        occ_id = f"OCC_{sample['sampleId']}_{asv['id']}"
        remarks = f"Guild={asv.get('guild', 'Unassigned')};Flags={';'.join(asv.get('flags', []))}"
        
        row = [
            occ_id,
            event_id,
            'MaterialSample',
            str(asv.get('reads', 0)),
            'DNA sequence reads',
            deepest_call.get('name', 'Unassigned'),
            deepest_call.get('rank', 'unranked'),
            lineage_dict.get('kingdom', ''),
            lineage_dict.get('phylum', ''),
            lineage_dict.get('class', ''),
            lineage_dict.get('order', ''),
            lineage_dict.get('family', ''),
            lineage_dict.get('genus', ''),
            remarks,
            asv.get('sequence', '')
        ]
        occ_rows.append('\t'.join(row))

    occ_tsv = '\t'.join(occ_headers) + '\n' + '\n'.join(occ_rows) + '\n'

    # 3. meta.xml descriptor
    meta_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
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
"""

    with zipfile.ZipFile(output_zip_path, 'w', zipfile.ZIP_DEFLATED) as zip_f:
        zip_f.writestr('event.txt', event_tsv)
        zip_f.writestr('occurrence.txt', occ_tsv)
        zip_f.writestr('meta.xml', meta_xml)

    return output_zip_path


if __name__ == '__main__':
    data_dir = os.path.join(os.path.dirname(__file__), '..', 'frontend', 'src', 'data')
    report_file = os.path.join(data_dir, 'pipeline_report_output.json')

    if os.path.exists(report_file):
        with open(report_file, 'r', encoding='utf-8') as f:
            rep = json.load(f)

        biom_out = os.path.join(data_dir, f"{rep['sample']['sampleId']}.biom.json")
        dwc_out = os.path.join(data_dir, f"{rep['sample']['sampleId']}_dwca.zip")

        export_biom_21(rep, biom_out)
        export_darwin_core_archive(rep, dwc_out)
        print(f"Exported BIOM 2.1 to {biom_out}")
        print(f"Exported Darwin Core Archive to {dwc_out}")
