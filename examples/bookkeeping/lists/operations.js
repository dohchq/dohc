const definition = {"formatVersion":1,"datasetId":"43991b52-828d-4030-b309-439b71faeec6","name":"43991b52-828d-4030-b309-439b71faeec6","schemaPath":"schema.sql","operationsPath":"operations.js","tables":[{"tableId":"6b9cf7f2-7b43-5170-aafa-62202decdb4a","name":"6b9cf7f2-7b43-5170-aafa-62202decdb4a","sqlName":"receipts","primaryKey":"id","fields":[{"fieldId":"8ff45178-c2be-50a9-b112-a934f905e3a2","name":"8ff45178-c2be-50a9-b112-a934f905e3a2","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"2ded63b4-82b3-50ce-9076-3798a97b4ecf","name":"2ded63b4-82b3-50ce-9076-3798a97b4ecf","sqlColumn":"receipt","type":"text","required":true,"unique":false},{"fieldId":"3ba11719-7fdf-5a38-9f7c-9a6d3555680c","name":"3ba11719-7fdf-5a38-9f7c-9a6d3555680c","sqlColumn":"category","type":"select","required":false,"unique":false,"options":["Supplies","Software","Travel","Meals"]},{"fieldId":"1dd288d2-5dc7-5824-90dc-4242d4e5f6a4","name":"1dd288d2-5dc7-5824-90dc-4242d4e5f6a4","sqlColumn":"amount","type":"number","required":false,"unique":false},{"fieldId":"13202413-2ebe-5a73-8f83-b296c0c02126","name":"13202413-2ebe-5a73-8f83-b296c0c02126","sqlColumn":"date","type":"date","required":false,"unique":false},{"fieldId":"4c4c7679-3c20-5c10-a5be-37474d5514a8","name":"4c4c7679-3c20-5c10-a5be-37474d5514a8","sqlColumn":"in_the_books","type":"checkbox","required":false,"unique":false}]},{"tableId":"d38c38ca-c682-5115-b71d-c0a1bf362094","name":"d38c38ca-c682-5115-b71d-c0a1bf362094","sqlName":"bills","primaryKey":"id","fields":[{"fieldId":"262ea928-d5d2-53ba-9b6a-a0bd12cb2005","name":"262ea928-d5d2-53ba-9b6a-a0bd12cb2005","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"52ff36f0-7f6b-5b44-9cad-dd1e0d11b291","name":"52ff36f0-7f6b-5b44-9cad-dd1e0d11b291","sqlColumn":"bill","type":"text","required":true,"unique":false},{"fieldId":"b9e7181e-f65d-53ce-9be5-5b35d33c1a5b","name":"b9e7181e-f65d-53ce-9be5-5b35d33c1a5b","sqlColumn":"due","type":"date","required":false,"unique":false},{"fieldId":"013156bb-9d1a-5ac6-ad8d-a998ef64b9f4","name":"013156bb-9d1a-5ac6-ad8d-a998ef64b9f4","sqlColumn":"amount","type":"number","required":false,"unique":false},{"fieldId":"213efa47-5ec4-5741-9710-8647a0734f21","name":"213efa47-5ec4-5741-9710-8647a0734f21","sqlColumn":"status","type":"select","required":false,"unique":false,"options":["To pay","Paid"]}]}],"operations":[{"operationId":"5bde8884-592f-57d5-b0de-a7bd6bb9d0bd","name":"listReceipts","label":"Read receipts","tableId":"6b9cf7f2-7b43-5170-aafa-62202decdb4a","kind":"read","access":"helper","readOnly":true,"fieldIds":["8ff45178-c2be-50a9-b112-a934f905e3a2","2ded63b4-82b3-50ce-9076-3798a97b4ecf","3ba11719-7fdf-5a38-9f7c-9a6d3555680c","1dd288d2-5dc7-5824-90dc-4242d4e5f6a4","13202413-2ebe-5a73-8f83-b296c0c02126","4c4c7679-3c20-5c10-a5be-37474d5514a8"]},{"operationId":"c0a575c4-871f-56b2-824b-27e2842abd86","name":"addReceipt","label":"Add a receipt","tableId":"6b9cf7f2-7b43-5170-aafa-62202decdb4a","kind":"create","access":"helper","readOnly":false,"fieldIds":["2ded63b4-82b3-50ce-9076-3798a97b4ecf","3ba11719-7fdf-5a38-9f7c-9a6d3555680c","1dd288d2-5dc7-5824-90dc-4242d4e5f6a4","13202413-2ebe-5a73-8f83-b296c0c02126","4c4c7679-3c20-5c10-a5be-37474d5514a8"]},{"operationId":"d4e01a1c-5e87-52ae-b19c-39458dd565a7","name":"editReceipt","label":"Change a receipt","tableId":"6b9cf7f2-7b43-5170-aafa-62202decdb4a","kind":"edit","access":"helper","readOnly":false,"fieldIds":["2ded63b4-82b3-50ce-9076-3798a97b4ecf","3ba11719-7fdf-5a38-9f7c-9a6d3555680c","1dd288d2-5dc7-5824-90dc-4242d4e5f6a4","13202413-2ebe-5a73-8f83-b296c0c02126","4c4c7679-3c20-5c10-a5be-37474d5514a8"]},{"operationId":"29cce8d5-fe22-5ba3-b252-81525d80dcab","name":"deleteReceipt","label":"Delete a receipt","tableId":"6b9cf7f2-7b43-5170-aafa-62202decdb4a","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]},{"operationId":"332e9781-3cbd-5c19-9865-9a0f8512a760","name":"listBills","label":"Read bills","tableId":"d38c38ca-c682-5115-b71d-c0a1bf362094","kind":"read","access":"helper","readOnly":true,"fieldIds":["262ea928-d5d2-53ba-9b6a-a0bd12cb2005","52ff36f0-7f6b-5b44-9cad-dd1e0d11b291","b9e7181e-f65d-53ce-9be5-5b35d33c1a5b","013156bb-9d1a-5ac6-ad8d-a998ef64b9f4","213efa47-5ec4-5741-9710-8647a0734f21"]},{"operationId":"57a1b4fa-c381-5b8a-afe9-455cb64bcefb","name":"addBill","label":"Add a bill","tableId":"d38c38ca-c682-5115-b71d-c0a1bf362094","kind":"create","access":"helper","readOnly":false,"fieldIds":["52ff36f0-7f6b-5b44-9cad-dd1e0d11b291","b9e7181e-f65d-53ce-9be5-5b35d33c1a5b","013156bb-9d1a-5ac6-ad8d-a998ef64b9f4","213efa47-5ec4-5741-9710-8647a0734f21"]},{"operationId":"b5432602-f650-5060-8c1e-176a6c4e57b4","name":"editBill","label":"Change a bill","tableId":"d38c38ca-c682-5115-b71d-c0a1bf362094","kind":"edit","access":"helper","readOnly":false,"fieldIds":["52ff36f0-7f6b-5b44-9cad-dd1e0d11b291","b9e7181e-f65d-53ce-9be5-5b35d33c1a5b","013156bb-9d1a-5ac6-ad8d-a998ef64b9f4","213efa47-5ec4-5741-9710-8647a0734f21"]},{"operationId":"519ed9bb-bf1a-5318-af46-0026e28328f7","name":"deleteBill","label":"Delete a bill","tableId":"d38c38ca-c682-5115-b71d-c0a1bf362094","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]}]};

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
