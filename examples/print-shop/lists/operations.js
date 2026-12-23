const definition = {"formatVersion":1,"datasetId":"7173caf3-f6c5-45ef-9ab5-0ccdac38b7db","name":"7173caf3-f6c5-45ef-9ab5-0ccdac38b7db","schemaPath":"schema.sql","operationsPath":"operations.js","tables":[{"tableId":"7e4ad628-7303-50d0-b19f-ec3d2cf89299","name":"7e4ad628-7303-50d0-b19f-ec3d2cf89299","sqlName":"stock","primaryKey":"id","fields":[{"fieldId":"37f8d3b9-785c-525a-ad50-25506d06e28e","name":"37f8d3b9-785c-525a-ad50-25506d06e28e","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"aa809be5-ed67-5026-93bf-6131f7b63d50","name":"aa809be5-ed67-5026-93bf-6131f7b63d50","sqlColumn":"print","type":"text","required":true,"unique":false},{"fieldId":"25919baf-1c07-5344-9d7e-bc37f34a1e3d","name":"25919baf-1c07-5344-9d7e-bc37f34a1e3d","sqlColumn":"price","type":"number","required":false,"unique":false},{"fieldId":"e202ad3b-496a-567a-9c80-31ed29fa0e8f","name":"e202ad3b-496a-567a-9c80-31ed29fa0e8f","sqlColumn":"left","type":"number","required":false,"unique":false},{"fieldId":"bb29de83-f1b1-59bf-b959-f5c518a19cda","name":"bb29de83-f1b1-59bf-b959-f5c518a19cda","sqlColumn":"reorder_at","type":"number","required":false,"unique":false}]},{"tableId":"0c29b3a2-af16-57f8-976d-ebb7f09a5e2b","name":"0c29b3a2-af16-57f8-976d-ebb7f09a5e2b","sqlName":"orders","primaryKey":"id","fields":[{"fieldId":"aeac8923-0c3a-5a0b-a1a7-b4fc7197c799","name":"aeac8923-0c3a-5a0b-a1a7-b4fc7197c799","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"ac3df672-7fb6-5dc7-ae3c-8502dab11cb0","name":"ac3df672-7fb6-5dc7-ae3c-8502dab11cb0","sqlColumn":"customer","type":"text","required":true,"unique":false},{"fieldId":"c9478d6d-1d6d-5287-9c24-b2379a1c2da4","name":"c9478d6d-1d6d-5287-9c24-b2379a1c2da4","sqlColumn":"print","type":"text","required":false,"unique":false},{"fieldId":"b3cdb5f8-0070-54d5-9a59-a27872aba5bb","name":"b3cdb5f8-0070-54d5-9a59-a27872aba5bb","sqlColumn":"copies","type":"number","required":false,"unique":false},{"fieldId":"1df61b3b-e4f1-595e-a3e1-f17cfdb93d8b","name":"1df61b3b-e4f1-595e-a3e1-f17cfdb93d8b","sqlColumn":"total","type":"number","required":false,"unique":false},{"fieldId":"693d6f3f-f720-5a94-bc72-98cbd745c9b5","name":"693d6f3f-f720-5a94-bc72-98cbd745c9b5","sqlColumn":"status","type":"select","required":false,"unique":false,"options":["New","Packed","Sent"]},{"fieldId":"146753c5-a730-5fc2-bb9b-c3f6230f063b","name":"146753c5-a730-5fc2-bb9b-c3f6230f063b","sqlColumn":"ordered","type":"date","required":false,"unique":false}]}],"operations":[{"operationId":"9b76ea63-7326-58f9-a14d-463b2eb29d34","name":"listStock","label":"Read stock","tableId":"7e4ad628-7303-50d0-b19f-ec3d2cf89299","kind":"read","access":"helper","readOnly":true,"fieldIds":["37f8d3b9-785c-525a-ad50-25506d06e28e","aa809be5-ed67-5026-93bf-6131f7b63d50","25919baf-1c07-5344-9d7e-bc37f34a1e3d","e202ad3b-496a-567a-9c80-31ed29fa0e8f","bb29de83-f1b1-59bf-b959-f5c518a19cda"]},{"operationId":"2b2fc3ce-0353-52b6-a3ce-3ff191315286","name":"addPrint","label":"Add a print","tableId":"7e4ad628-7303-50d0-b19f-ec3d2cf89299","kind":"create","access":"helper","readOnly":false,"fieldIds":["aa809be5-ed67-5026-93bf-6131f7b63d50","25919baf-1c07-5344-9d7e-bc37f34a1e3d","e202ad3b-496a-567a-9c80-31ed29fa0e8f","bb29de83-f1b1-59bf-b959-f5c518a19cda"]},{"operationId":"f7a5233d-208a-5815-9ef4-513baae7d41b","name":"editPrint","label":"Change a print","tableId":"7e4ad628-7303-50d0-b19f-ec3d2cf89299","kind":"edit","access":"helper","readOnly":false,"fieldIds":["aa809be5-ed67-5026-93bf-6131f7b63d50","25919baf-1c07-5344-9d7e-bc37f34a1e3d","e202ad3b-496a-567a-9c80-31ed29fa0e8f","bb29de83-f1b1-59bf-b959-f5c518a19cda"]},{"operationId":"6ad73cbb-7daf-5763-b850-15d2dd6135c8","name":"deletePrint","label":"Delete a print","tableId":"7e4ad628-7303-50d0-b19f-ec3d2cf89299","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]},{"operationId":"6582cdc4-8b69-5313-bb53-20a771d4e961","name":"listOrders","label":"Read orders","tableId":"0c29b3a2-af16-57f8-976d-ebb7f09a5e2b","kind":"read","access":"helper","readOnly":true,"fieldIds":["aeac8923-0c3a-5a0b-a1a7-b4fc7197c799","ac3df672-7fb6-5dc7-ae3c-8502dab11cb0","c9478d6d-1d6d-5287-9c24-b2379a1c2da4","b3cdb5f8-0070-54d5-9a59-a27872aba5bb","1df61b3b-e4f1-595e-a3e1-f17cfdb93d8b","693d6f3f-f720-5a94-bc72-98cbd745c9b5","146753c5-a730-5fc2-bb9b-c3f6230f063b"]},{"operationId":"44ba8dc6-0ec1-5801-bf0b-c94b682f569f","name":"addOrder","label":"Add an order","tableId":"0c29b3a2-af16-57f8-976d-ebb7f09a5e2b","kind":"create","access":"helper","readOnly":false,"fieldIds":["ac3df672-7fb6-5dc7-ae3c-8502dab11cb0","c9478d6d-1d6d-5287-9c24-b2379a1c2da4","b3cdb5f8-0070-54d5-9a59-a27872aba5bb","1df61b3b-e4f1-595e-a3e1-f17cfdb93d8b","693d6f3f-f720-5a94-bc72-98cbd745c9b5","146753c5-a730-5fc2-bb9b-c3f6230f063b"]},{"operationId":"842a38eb-15aa-5ad5-a519-e4848e7a0c5f","name":"editOrder","label":"Change an order","tableId":"0c29b3a2-af16-57f8-976d-ebb7f09a5e2b","kind":"edit","access":"helper","readOnly":false,"fieldIds":["ac3df672-7fb6-5dc7-ae3c-8502dab11cb0","c9478d6d-1d6d-5287-9c24-b2379a1c2da4","b3cdb5f8-0070-54d5-9a59-a27872aba5bb","1df61b3b-e4f1-595e-a3e1-f17cfdb93d8b","693d6f3f-f720-5a94-bc72-98cbd745c9b5","146753c5-a730-5fc2-bb9b-c3f6230f063b"]},{"operationId":"bc286289-4092-53fc-aa82-47498416dd1e","name":"deleteOrder","label":"Delete an order","tableId":"0c29b3a2-af16-57f8-976d-ebb7f09a5e2b","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]}]};

const q = name => '"' + name + '"';
const own = (object, key) => Object.hasOwn(object, key);
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function invalid(ctx) { ctx.refuse('invalid_input', 'Check the fields and try again.'); }
function write(ctx, sql, params) {
  try { return ctx.db.execute(sql, params); }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/UNIQUE constraint failed/.test(message)) ctx.refuse('not_unique','A record already uses this value. Choose another value.');
    if (/FOREIGN KEY constraint failed|Unknown related record|Record is still linked/.test(message)) ctx.refuse('relation_conflict','Check the linked records before making this change.');
    throw error;
  }
}
function valid(field, value) {
  if (value === null) return !field.required;
  switch (field.type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'checkbox': return typeof value === 'boolean';
    case 'text': return typeof value === 'string';
    case 'date': { if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false; const time = new Date(value + 'T00:00:00.000Z'); return Number.isFinite(time.getTime()) && time.toISOString().slice(0,10) === value; }
    case 'url': return typeof value === 'string' && /^https?:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/i.test(value);
    case 'select': return field.options.includes(value);
    case 'multi-select': return Array.isArray(value) && value.every(item => field.options.includes(item)) && new Set(value).size === value.length;
    case 'attachment': return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
    case 'relation': {
      const table = definition.tables.find(table => table.tableId === field.relation.tableId);
      const target = table.fields.find(item => item.fieldId === field.relation.fieldId);
      const scalar = item => target.type === 'number' ? typeof item === 'number' && Number.isFinite(item) && (target.sqlColumn !== table.primaryKey || Number.isSafeInteger(item)) : typeof item === 'string';
      return field.relation.many ? Array.isArray(value) && value.length <= 100 && value.every(scalar) && new Set(value).size === value.length : scalar(value);
    }
  }
  return false;
}
function encode(field, value) {
  if (value === null) return null;
  return field.type === 'checkbox' ? Number(value) : field.type === 'multi-select' || field.relation?.many ? JSON.stringify(value) : value;
}
function decode(field, value) {
  if (value === null) return null;
  return field.type === 'checkbox' ? value === 1 : field.type === 'multi-select' || field.relation?.many ? JSON.parse(value) : value;
}
function values(ctx, table, operation, input) {
  if (!object(input) || Object.keys(input).some(id => !operation.fieldIds.includes(id))) invalid(ctx);
  return Object.entries(input).map(([id, value]) => {
    const field = table.fields.find(field => field.fieldId === id);
    if (!valid(field, value) || (field.sqlColumn === table.primaryKey && field.type === 'number' && !Number.isSafeInteger(value))) invalid(ctx);
    if (field.type === 'attachment' && value !== null) ctx.files.attach(value);
    return { field, value: encode(field, value) };
  });
}
function recordId(ctx, primary, id) {
  if (primary.type === 'number' ? !Number.isSafeInteger(id) : typeof id !== 'string' || !id.length) invalid(ctx);
  return id;
}
function projected(table, fields, row) {
  return { id: row[table.primaryKey], version: row._record_version, values: Object.fromEntries(fields.map(field => [field.fieldId, decode(field, row[field.sqlColumn])])) };
}
globalThis.operations = Object.fromEntries(definition.operations.map(operation => [operation.name, (ctx, input) => {
  if (ctx.caller.kind !== 'owner' && ctx.caller.kind !== 'automation' && operation.access !== 'link' && !(operation.kind === 'read' && operation.access === 'helper' && (ctx.caller.kind === 'link' || ctx.caller.kind === 'named') && ctx.caller.approvedRead === operation.operationId) && !(operation.access === 'helper' && ctx.caller.kind === 'named' && ctx.caller.helper === true)) ctx.refuse('forbidden', 'You do not have access to this operation.');
  if (!object(input)) invalid(ctx);
  const table = definition.tables.find(table => table.tableId === operation.tableId);
  const primary = table.fields.find(field => field.sqlColumn === table.primaryKey);
  const fields = table.fields.filter(field => operation.fieldIds.includes(field.fieldId));
  const name = q(table.sqlName), pk = q(table.primaryKey);
  if (operation.kind === 'read') {
    if (Object.keys(input).some(key => !['limit','after','search','filters','sort','range','group','groupBy','groupAfter'].includes(key))) invalid(ctx);
    const limit = input.limit === undefined ? 50 : input.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid(ctx);
    let sortField = primary, direction = 'asc';
    if (input.sort !== undefined) {
      if (!object(input.sort) || Object.keys(input.sort).some(key => !['fieldId','direction'].includes(key))) invalid(ctx);
      sortField = fields.find(field => field.fieldId === input.sort.fieldId);
      direction = input.sort.direction;
      if (!sortField || !['asc','desc'].includes(direction) || ['attachment','multi-select'].includes(sortField.type) || sortField.relation?.many) invalid(ctx);
    }
    const column = q(sortField.sqlColumn), terms = [], params = [], compare = direction === 'asc' ? '>' : '<';
    if (input.after !== undefined && input.after !== null) {
      const cursor = input.after;
      if (!object(cursor) || Object.keys(cursor).some(key => !['id','value'].includes(key)) || !own(cursor,'value') || !valid(sortField,cursor.value)) invalid(ctx);
      const id = recordId(ctx, primary, cursor.id), value = encode(sortField,cursor.value);
      if (value === null) { terms.push('(' + column + ' IS NOT NULL OR (' + column + ' IS NULL AND ' + pk + compare + '?))'); params.push(id); }
      else { terms.push('(' + column + compare + '? OR (' + column + ' = ? AND ' + pk + compare + '?))'); params.push(value,value,id); }
    }
    if (input.search !== undefined) {
      if (typeof input.search !== 'string' || input.search.length > 200) invalid(ctx);
      const searchable = fields.filter(field => ['text','url','select'].includes(field.type));
      if (!searchable.length) terms.push('0');
      else { params.push(input.search); terms.push('(' + searchable.map(field => 'instr(lower(' + q(field.sqlColumn) + '),lower(?' + params.length + ')) > 0').join(' OR ') + ')'); }
    }
    if (input.filters !== undefined) {
      if (!Array.isArray(input.filters) || input.filters.length > 20) invalid(ctx);
      for (const filter of input.filters) {
        if (!object(filter) || Object.keys(filter).some(key => !['fieldId','value'].includes(key))) invalid(ctx);
        const field = fields.find(field => field.fieldId === filter.fieldId);
        if (!field || !valid(field,filter.value)) invalid(ctx);
        terms.push(q(field.sqlColumn) + ' IS ?'); params.push(encode(field,filter.value));
      }
    }
    if (input.group !== undefined) {
      const group = input.group, field = object(group) && fields.find(field => field.fieldId === group.fieldId);
      if (!field || Object.keys(group).some(key => !['fieldId','value'].includes(key)) || !valid(field,group.value)) invalid(ctx);
      terms.push(q(field.sqlColumn) + ' IS ?'); params.push(encode(field,group.value));
    }
    if (input.range !== undefined) {
      const range = input.range, field = object(range) && fields.find(field => field.fieldId === range.fieldId);
      if (!field || field.type !== 'date' || Object.keys(range).some(key => !['fieldId','start','end'].includes(key)) || typeof range.start !== 'string' || typeof range.end !== 'string' || !valid(field,range.start) || !valid(field,range.end) || range.start >= range.end) invalid(ctx);
      terms.push(q(field.sqlColumn) + ' >= ? AND ' + q(field.sqlColumn) + ' < ?'); params.push(range.start,range.end);
    }
    if (input.groupBy !== undefined) {
      const field = fields.find(field => field.fieldId === input.groupBy);
      if (!field || ['attachment','multi-select'].includes(field.type) || field.relation?.many || input.after !== undefined || input.sort !== undefined || limit > 8) invalid(ctx);
      const group = q(field.sqlColumn);
      if (input.groupAfter !== undefined) {
        const cursor = input.groupAfter;
        if (!object(cursor) || Object.keys(cursor).length !== 1 || !own(cursor,'value') || !valid(field,cursor.value)) invalid(ctx);
        if (cursor.value === null) terms.push(group + ' IS NOT NULL');
        else { terms.push(group + ' > ?'); params.push(encode(field,cursor.value)); }
      }
      params.push(limit + 1);
      const rows = ctx.db.query('SELECT DISTINCT ' + group + ' AS value FROM ' + name + (terms.length ? ' WHERE ' + terms.join(' AND ') : '') + ' ORDER BY ' + group + ' ASC NULLS FIRST LIMIT ?',params);
      const more = rows.length > limit; if (more) rows.pop();
      return { groupBy: field.fieldId, groups: rows.map(row => decode(field,row.value)), nextGroupCursor: more ? {value:decode(field,rows[rows.length-1].value)} : null };
    }
    if (input.groupAfter !== undefined) invalid(ctx);
    const selected = [...new Set([table.primaryKey,'_record_version',sortField.sqlColumn,...fields.map(field => field.sqlColumn)])].map(q).join(',');
    params.push(limit + 1);
    const rows = ctx.db.query('SELECT ' + selected + ' FROM ' + name + (terms.length ? ' WHERE ' + terms.join(' AND ') : '') + ' ORDER BY ' + column + ' ' + direction + ' NULLS FIRST,' + pk + ' ' + direction + ' LIMIT ?',params);
    const more = rows.length > limit; if (more) rows.pop();
    const last = rows[rows.length - 1];
    return {rows:rows.map(row => projected(table,fields,row)),nextCursor:more ? {id:last[table.primaryKey],value:decode(sortField,last[sortField.sqlColumn])} : null,...(input.range ? {range:input.range} : {}),...(input.group ? {group:input.group} : {})};
  }
  if (operation.kind === 'create') {
    if (Object.keys(input).some(key => key !== 'values')) invalid(ctx);
    const supplied = values(ctx,table,operation,input.values);
    let id = supplied.find(entry => entry.field.sqlColumn === table.primaryKey)?.value;
    if (id === undefined) { if (primary.type !== 'text') invalid(ctx); id = ctx.requestId; supplied.push({field:primary,value:id}); }
    recordId(ctx,primary,id);
    for (const field of table.fields) if (field.required && !own(field,'default') && !supplied.some(entry => entry.field.fieldId === field.fieldId)) invalid(ctx);
    write(ctx,'INSERT INTO ' + name + ' (' + supplied.map(entry => q(entry.field.sqlColumn)).join(',') + ') VALUES (' + supplied.map(() => '?').join(',') + ')',supplied.map(entry => entry.value));
    return {id,version:1};
  }
  if (Object.keys(input).some(key => !['id','expectedVersion',...(operation.kind === 'edit' ? ['values'] : [])].includes(key))) invalid(ctx);
  const id = recordId(ctx,primary,input.id);
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || input.expectedVersion >= Number.MAX_SAFE_INTEGER) invalid(ctx);
  const current = ctx.db.query('SELECT ' + [...new Set([table.primaryKey,'_record_version',...fields.map(field => field.sqlColumn)])].map(q).join(',') + ' FROM ' + name + ' WHERE ' + pk + '=?',[id])[0];
  if (!current) ctx.refuse('not_found','This record no longer exists. Refresh the table.');
  if (current._record_version !== input.expectedVersion) ctx.refuse('stale_record','This record changed. Refresh the table before editing it.');
  if (operation.kind === 'delete') {
    write(ctx,'DELETE FROM ' + name + ' WHERE ' + pk + '=? AND "_record_version"=?',[id,input.expectedVersion]);
    return {id,version:input.expectedVersion,deleted:true};
  }
  const supplied = values(ctx,table,operation,input.values);
  if (!supplied.length) invalid(ctx);
  write(ctx,'UPDATE ' + name + ' SET ' + supplied.map(entry => q(entry.field.sqlColumn) + '=?').join(',') + ',"_record_version"="_record_version"+1 WHERE ' + pk + '=? AND "_record_version"=' + input.expectedVersion,[...supplied.map(entry => entry.value),id]);
  return {id,version:input.expectedVersion+1,priorValues:Object.fromEntries(supplied.map(entry => [entry.field.fieldId,decode(entry.field,current[entry.field.sqlColumn])]))};
}]));
