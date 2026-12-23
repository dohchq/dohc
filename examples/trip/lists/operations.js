const definition = {"formatVersion":1,"datasetId":"7b1f0e52-6a3c-4d0e-9f51-2c8a4e6d1a01","name":"7b1f0e52-6a3c-4d0e-9f51-2c8a4e6d1a01","schemaPath":"schema.sql","operationsPath":"operations.js","tables":[{"tableId":"cb6c699a-ec48-586a-b1ba-4a1ceccdddc5","name":"cb6c699a-ec48-586a-b1ba-4a1ceccdddc5","sqlName":"guests","primaryKey":"id","fields":[{"fieldId":"92a0ab8a-f3a2-5f06-8882-46bcf265a359","name":"92a0ab8a-f3a2-5f06-8882-46bcf265a359","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"460523b5-d1cf-56de-bbbe-41f115b3143f","name":"460523b5-d1cf-56de-bbbe-41f115b3143f","sqlColumn":"name","type":"text","required":true,"unique":false},{"fieldId":"62466be8-4834-5fed-b0ff-68fd48b0f779","name":"62466be8-4834-5fed-b0ff-68fd48b0f779","sqlColumn":"status","type":"select","required":false,"unique":false,"options":["Invited","Going","Can't come"]},{"fieldId":"1d69687a-da52-50f8-b8e0-dec6eee1ed96","name":"1d69687a-da52-50f8-b8e0-dec6eee1ed96","sqlColumn":"arrives","type":"date","required":false,"unique":false},{"fieldId":"6329127e-00d0-54dc-b4f6-457409793c20","name":"6329127e-00d0-54dc-b4f6-457409793c20","sqlColumn":"paid","type":"checkbox","required":false,"unique":false}]},{"tableId":"53489e26-b986-530c-ac00-3e855c13cf35","name":"53489e26-b986-530c-ac00-3e855c13cf35","sqlName":"itinerary","primaryKey":"id","fields":[{"fieldId":"db587de2-7b77-500c-a9a7-b60d31d7a83d","name":"db587de2-7b77-500c-a9a7-b60d31d7a83d","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"c33e74e4-44cf-5d9e-88d6-27db468d0db9","name":"c33e74e4-44cf-5d9e-88d6-27db468d0db9","sqlColumn":"plan","type":"text","required":true,"unique":false},{"fieldId":"a59627b5-9a5c-5007-842f-44a612d13929","name":"a59627b5-9a5c-5007-842f-44a612d13929","sqlColumn":"day","type":"date","required":false,"unique":false},{"fieldId":"cc00a904-d698-5260-a393-5a8bc67890d9","name":"cc00a904-d698-5260-a393-5a8bc67890d9","sqlColumn":"time","type":"text","required":false,"unique":false},{"fieldId":"674e2227-a409-55bc-98e2-86eb674dcd45","name":"674e2227-a409-55bc-98e2-86eb674dcd45","sqlColumn":"status","type":"select","required":false,"unique":false,"options":["Idea","Booked"]}]},{"tableId":"b0d51827-a361-5904-bea6-917d03be076f","name":"b0d51827-a361-5904-bea6-917d03be076f","sqlName":"expenses","primaryKey":"id","fields":[{"fieldId":"46b42f6a-8918-54e1-85d4-1ecf01534790","name":"46b42f6a-8918-54e1-85d4-1ecf01534790","sqlColumn":"id","type":"text","required":true,"unique":true,"generated":"record-id"},{"fieldId":"db443a01-76e7-5d5f-8ff1-686e9bddb4dc","name":"db443a01-76e7-5d5f-8ff1-686e9bddb4dc","sqlColumn":"expense","type":"text","required":true,"unique":false},{"fieldId":"ece27349-598a-515d-88a7-270bdcbf9bf0","name":"ece27349-598a-515d-88a7-270bdcbf9bf0","sqlColumn":"paid_by","type":"text","required":false,"unique":false},{"fieldId":"e4603f1d-5c87-5000-ad6e-326966fa54c8","name":"e4603f1d-5c87-5000-ad6e-326966fa54c8","sqlColumn":"amount","type":"number","required":false,"unique":false}]}],"operations":[{"operationId":"2153b6f5-fa8c-5c37-b510-6299b439db2d","name":"listGuests","label":"Read guests","tableId":"cb6c699a-ec48-586a-b1ba-4a1ceccdddc5","kind":"read","access":"helper","readOnly":true,"fieldIds":["92a0ab8a-f3a2-5f06-8882-46bcf265a359","460523b5-d1cf-56de-bbbe-41f115b3143f","62466be8-4834-5fed-b0ff-68fd48b0f779","1d69687a-da52-50f8-b8e0-dec6eee1ed96","6329127e-00d0-54dc-b4f6-457409793c20"]},{"operationId":"54574f70-31b9-5bc7-b790-3b212f403c31","name":"addGuest","label":"Add a guest","tableId":"cb6c699a-ec48-586a-b1ba-4a1ceccdddc5","kind":"create","access":"helper","readOnly":false,"fieldIds":["460523b5-d1cf-56de-bbbe-41f115b3143f","62466be8-4834-5fed-b0ff-68fd48b0f779","1d69687a-da52-50f8-b8e0-dec6eee1ed96","6329127e-00d0-54dc-b4f6-457409793c20"]},{"operationId":"21f17bef-5bfd-5cf2-831c-3dff2bdf78d9","name":"editGuest","label":"Change a guest","tableId":"cb6c699a-ec48-586a-b1ba-4a1ceccdddc5","kind":"edit","access":"helper","readOnly":false,"fieldIds":["460523b5-d1cf-56de-bbbe-41f115b3143f","62466be8-4834-5fed-b0ff-68fd48b0f779","1d69687a-da52-50f8-b8e0-dec6eee1ed96","6329127e-00d0-54dc-b4f6-457409793c20"]},{"operationId":"e227f53e-7e89-5217-a5fd-ceaf25aa0f66","name":"deleteGuest","label":"Delete a guest","tableId":"cb6c699a-ec48-586a-b1ba-4a1ceccdddc5","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]},{"operationId":"79bae2b2-340a-58cb-bcc0-212082eb26e4","name":"listItinerary","label":"Read itinerary","tableId":"53489e26-b986-530c-ac00-3e855c13cf35","kind":"read","access":"helper","readOnly":true,"fieldIds":["db587de2-7b77-500c-a9a7-b60d31d7a83d","c33e74e4-44cf-5d9e-88d6-27db468d0db9","a59627b5-9a5c-5007-842f-44a612d13929","cc00a904-d698-5260-a393-5a8bc67890d9","674e2227-a409-55bc-98e2-86eb674dcd45"]},{"operationId":"800f540a-9716-503c-9cf2-b7e7b9111c39","name":"addPlan","label":"Add a plan","tableId":"53489e26-b986-530c-ac00-3e855c13cf35","kind":"create","access":"helper","readOnly":false,"fieldIds":["c33e74e4-44cf-5d9e-88d6-27db468d0db9","a59627b5-9a5c-5007-842f-44a612d13929","cc00a904-d698-5260-a393-5a8bc67890d9","674e2227-a409-55bc-98e2-86eb674dcd45"]},{"operationId":"dd50f81f-9f60-5096-9feb-c430c0bdfd1f","name":"editPlan","label":"Change a plan","tableId":"53489e26-b986-530c-ac00-3e855c13cf35","kind":"edit","access":"helper","readOnly":false,"fieldIds":["c33e74e4-44cf-5d9e-88d6-27db468d0db9","a59627b5-9a5c-5007-842f-44a612d13929","cc00a904-d698-5260-a393-5a8bc67890d9","674e2227-a409-55bc-98e2-86eb674dcd45"]},{"operationId":"305943f3-5963-53af-98f2-8b8daedb0fe5","name":"deletePlan","label":"Delete a plan","tableId":"53489e26-b986-530c-ac00-3e855c13cf35","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]},{"operationId":"1eb9b502-d674-5b20-950f-bfac7f27d52f","name":"listExpenses","label":"Read expenses","tableId":"b0d51827-a361-5904-bea6-917d03be076f","kind":"read","access":"helper","readOnly":true,"fieldIds":["46b42f6a-8918-54e1-85d4-1ecf01534790","db443a01-76e7-5d5f-8ff1-686e9bddb4dc","ece27349-598a-515d-88a7-270bdcbf9bf0","e4603f1d-5c87-5000-ad6e-326966fa54c8"]},{"operationId":"f5fbc314-c371-5d15-bf18-f02d07a04015","name":"addExpense","label":"Add an expense","tableId":"b0d51827-a361-5904-bea6-917d03be076f","kind":"create","access":"helper","readOnly":false,"fieldIds":["db443a01-76e7-5d5f-8ff1-686e9bddb4dc","ece27349-598a-515d-88a7-270bdcbf9bf0","e4603f1d-5c87-5000-ad6e-326966fa54c8"]},{"operationId":"58d81b00-c9bd-52f2-bc28-f63687142287","name":"editExpense","label":"Change an expense","tableId":"b0d51827-a361-5904-bea6-917d03be076f","kind":"edit","access":"helper","readOnly":false,"fieldIds":["db443a01-76e7-5d5f-8ff1-686e9bddb4dc","ece27349-598a-515d-88a7-270bdcbf9bf0","e4603f1d-5c87-5000-ad6e-326966fa54c8"]},{"operationId":"7f7fb18e-adef-5daa-a1a3-ddfcc8e30597","name":"deleteExpense","label":"Delete an expense","tableId":"b0d51827-a361-5904-bea6-917d03be076f","kind":"delete","access":"owner","readOnly":false,"fieldIds":[]}]};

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
