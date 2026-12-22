/**
 * Where a cited source is actually read.
 *
 * For most sources that is the address the record cites. Two publishers do not
 * serve their documents there to a program, and offer an API instead:
 *
 * - federalregister.gov sends every automated request to a "Request Access"
 *   page, answered 200, which points at its API;
 * - news.ontario.ca serves an empty shell that a browser fills from
 *   api.news.ontario.ca.
 *
 * Readers and the issue keep the cited address. Only the request goes elsewhere.
 *
 * Each publisher names the fields that are fingerprinted. The rest of an answer
 * holds page-view counters and cache times, which would report drift on
 * documents nobody has touched.
 */

/* `corrections` lists the documents that correct this one, which is the change
   to a cited proclamation most worth hearing about. The two notes fields are
   where the Register records that an order was amended or revoked. */
const FR_FIELDS = [
  'document_number', 'title', 'type', 'subtype', 'citation', 'abstract', 'action', 'dates',
  'publication_date', 'signing_date', 'effective_on', 'correction_of', 'corrections',
  'disposition_notes', 'executive_order_notes'
];

const ONTARIO_FIELDS = [
  'content_title', 'content_subtitle', 'content_lead', 'content_body', 'quickfacts',
  'release_date_time'
];

/** The chosen fields as text, or null when the answer is not that document. */
function pick(body, fields, isIt) {
  let d;
  try { d = JSON.parse(body); } catch { return null; }
  d = isIt(d);
  if (!d) return null;
  return fields.map(f => {
    const v = d[f] ?? '';
    return `${f}: ${typeof v === 'string' ? v : JSON.stringify(v)}`;
  }).join('\n');
}

/**
 * @returns {null | { via: string, name: string, url: string, text: (body: string) => string|null }}
 *   null when the cited address is read as it stands.
 */
export function documentSource(cited) {
  const fr = /^https:\/\/www\.federalregister\.gov\/(?:documents\/\d{4}\/\d{2}\/\d{2}|d)\/([A-Z0-9]+(?:-[0-9]+)+)(?:[/?#]|$)/i.exec(cited);
  if (fr) {
    return {
      via: 'federalregister-api',
      name: 'the Federal Register API',
      url: `https://www.federalregister.gov/api/v1/documents/${fr[1]}.json?`
        + FR_FIELDS.map(f => `fields[]=${f}`).join('&'),
      text: body => pick(body, FR_FIELDS, d => (d && d.document_number === fr[1] && d.title ? d : null))
    };
  }
  const on = /^https:\/\/news\.ontario\.ca\/en\/release\/(\d+)(?:[/?#]|$)/i.exec(cited);
  if (on) {
    return {
      via: 'ontario-news-api',
      name: 'the Ontario newsroom API',
      url: `https://api.news.ontario.ca/api/v1/releases/${on[1]}?language=en`,
      text: body => pick(body, ONTARIO_FIELDS,
        d => (d && d.data && String(d.data.id) === on[1] && d.data.content_title ? d.data : null))
    };
  }
  return null;
}
