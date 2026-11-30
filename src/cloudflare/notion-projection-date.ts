/** Explicit projection policy for Notion date properties observed to retain
 * minute precision. Canonical Canvas timestamps remain untouched. This is not
 * a tolerance in readback: the projected value must still match exactly. */
export function notionProjectionDate(value:string|null):string|null {
 if(value===null)return null;
 if(typeof value!=='string')throw Error('Invalid Notion projection date');
 if(/^\d{4}-\d{2}-\d{2}$/.test(value)){
  const parsed=Date.parse(value);
  if(!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==value)throw Error('Invalid Notion projection date');
  return value;
 }
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))throw Error('Invalid Notion projection date');
 const parsed=Date.parse(value);
 if(!Number.isFinite(parsed))throw Error('Invalid Notion projection date');
 return new Date(Math.floor(parsed/60000)*60000).toISOString();
}
