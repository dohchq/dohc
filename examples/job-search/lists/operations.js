const definition = {"formatVersion":1,"datasetId":"e65b9433-c383-4989-8036-4eed3c234075","name":"e65b9433-c383-4989-8036-4eed3c234075","schemaPath":"schema.sql","operationsPath":"operations.js","tables":[{"tableId":"37213e9b-397d-5afd-8c28-a6f9fa912077","name":"37213e9b-397d-5afd-8c28-a6f9fa912077","sqlName":"applications","primaryKey":"id","fields":[{"fieldId":"75b6113c-231b-5383-a71b-3aff10de2101","name":"75b6113c-231b-5383-a71b-3aff10de2101","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"25a6df31-d46d-5fca-88bd-01d23ad09dc6","name":"25a6df31-d46d-5fca-88bd-01d23ad09dc6","sqlColumn":"company","type":"text","required":true,"unique":false},{"fieldId":"a7bc587b-2d1c-546a-8f51-b272dd6310dd","name":"a7bc587b-2d1c-546a-8f51-b272dd6310dd","sqlColumn":"role","type":"text","required":false,"unique":false},{"fieldId":"65106c94-cd4c-53c5-b96b-433c5026af24","name":"65106c94-cd4c-53c5-b96b-433c5026af24","sqlColumn":"status","type":"select","required":false,"unique":false,"options":["Saved","Applied","Interview","Offer"]},{"fieldId":"e70f6d4e-cbb9-5bfe-9c7b-70e5a5367a5c","name":"e70f6d4e-cbb9-5bfe-9c7b-70e5a5367a5c","sqlColumn":"next_step","type":"text","required":false,"unique":false},{"fieldId":"4dc5d668-71bb-569c-92a4-b5d8c5ed37e2","name":"4dc5d668-71bb-569c-92a4-b5d8c5ed37e2","sqlColumn":"next_date","type":"date","required":false,"unique":false}]},{"tableId":"3d1d1698-07a3-5c4d-a693-f3c4b63375e1","name":"3d1d1698-07a3-5c4d-a693-f3c4b63375e1","sqlName":"people","primaryKey":"id","fields":[{"fieldId":"f96c3c7d-cbfc-5d67-9d7c-55c3bffcbed7","name":"f96c3c7d-cbfc-5d67-9d7c-55c3bffcbed7","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"69c07ba2-a380-5abf-a54a-650f197f5890","name":"69c07ba2-a380-5abf-a54a-650f197f5890","sqlColumn":"name","type":"text","required":true,"unique":false},{"fieldId":"2807c2a8-8e8e-506e-85bc-4d01a207164d","name":"2807c2a8-8e8e-506e-85bc-4d01a207164d","sqlColumn":"company","type":"text","required":false,"unique":false},{"fieldId":"7faa028b-a2f7-515f-aeb5-4d10b6f2b006","name":"7faa028b-a2f7-515f-aeb5-4d10b6f2b006","sqlColumn":"how_we_met","type":"text","required":false,"unique":false}]}],"operations":[{"operationId":"e5a71b05-85cb-549d-8a57-709254ae898f","name":"listApplications","label":"Read applications","tableId":"37213e9b-397d-5afd-8c28-a6f9fa912077","kind":"read","access":"helper","readOnly":true,"fieldIds":["75b6113c-231b-5383-a71b-3aff10de2101","25a6df31-d46d-5fca-88bd-01d23ad09dc6","a7bc587b-2d1c-546a-8f51-b272dd6310dd","65106c94-cd4c-53c5-b96b-433c5026af24","e70f6d4e-cbb9-5bfe-9c7b-70e5a5367a5c","4dc5d668-71bb-569c-92a4-b5d8c5ed37e2"]},{"operationId":"7798005d-a812-5783-b8df-f8804c73be3e","name":"addApplication","label":"Add an application","tableId":"37213e9b-397d-5afd-8c28-a6f9fa912077","kind":"create","access":"helper","readOnly":false,"fieldIds":["25a6df31-d46d-5fca-88bd-01d23ad09dc6","a7bc587b-2d1c-546a-8f51-b272dd6310dd","65106c94-cd4c-53c5-b96b-433c5026af24","e70f6d4e-cbb9-5bfe-9c7b-70e5a5367a5c","4dc5d668-71bb-569c-92a4-b5d8c5ed37e2"]},{"operationId":"afc373c1-f375-5ae5-b84b-d3390f9ce29a","name":"editApplication","label":"Change an application","tableId":"37213e9b-397d-5afd-8c28-a6f9fa912077","kind":"edit","access":"helper","readOnly":false,"fieldIds":["25a6df31-d46d-5fca-88bd-01d23ad09dc6","a7bc587b-2d1c-546a-8f51-b272dd6310dd","65106c94-cd4c-53c5-b96b-433c5026af24","e70f6d4e-cbb9-5bfe-9c7b-70e5a5367a5c","4dc5d668-71bb-569c-92a4-b5d8c5ed37e2"]},{"operationId":"9bdaf639-a423-557e-9ab9-12718bff27df","name":"deleteApplication","label":"Delete an application","tableId":"37213e9b-397d-5afd-8c28-a6f9fa912077","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]},{"operationId":"3e1f5977-88dd-5c15-9740-87bd9947e419","name":"listPeople","label":"Read people","tableId":"3d1d1698-07a3-5c4d-a693-f3c4b63375e1","kind":"read","access":"helper","readOnly":true,"fieldIds":["f96c3c7d-cbfc-5d67-9d7c-55c3bffcbed7","69c07ba2-a380-5abf-a54a-650f197f5890","2807c2a8-8e8e-506e-85bc-4d01a207164d","7faa028b-a2f7-515f-aeb5-4d10b6f2b006"]},{"operationId":"4da7cf11-f771-524a-8199-cc7ade721c73","name":"addPerson","label":"Add a person","tableId":"3d1d1698-07a3-5c4d-a693-f3c4b63375e1","kind":"create","access":"helper","readOnly":false,"fieldIds":["69c07ba2-a380-5abf-a54a-650f197f5890","2807c2a8-8e8e-506e-85bc-4d01a207164d","7faa028b-a2f7-515f-aeb5-4d10b6f2b006"]},{"operationId":"f88b9851-497a-5506-a770-c37cd309ee53","name":"editPerson","label":"Change a person","tableId":"3d1d1698-07a3-5c4d-a693-f3c4b63375e1","kind":"edit","access":"helper","readOnly":false,"fieldIds":["69c07ba2-a380-5abf-a54a-650f197f5890","2807c2a8-8e8e-506e-85bc-4d01a207164d","7faa028b-a2f7-515f-aeb5-4d10b6f2b006"]},{"operationId":"a5509ac4-13b1-504f-abef-c155248353e9","name":"deletePerson","label":"Delete a person","tableId":"3d1d1698-07a3-5c4d-a693-f3c4b63375e1","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]}]};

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
