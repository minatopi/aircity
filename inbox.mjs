export const notificationsSql = "SELECT seq,kind,subject,reference,seen,created_at AS time FROM notifications WHERE owner=? ORDER BY seq DESC LIMIT 100";
export const messagesSql = "SELECT id,mode,author,peer,peer_name AS peerName,outgoing,body,created_at AS time FROM message_history WHERE owner=? ORDER BY seq DESC LIMIT 100";
const json = (data, status = 200) => Response.json(data, {
  status, headers: {'Cache-Control':'no-store'}
});
const invalid = () => json({error:'入力内容を確認してください。'},400);
const notFound = () => json({error:'対象が見つかりません。'},404);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = value => typeof value === 'string' && uuid.test(value);
export function messageText(value, max) {
  return typeof value === 'string' && value.trim() && Array.from(value.trim()).length <= max
    ? value.trim() : null;
}

export function notification(q, owner, id, kind, subject, reference, now) {
  return q('INSERT INTO notifications(owner,id,kind,subject,reference,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING',
    owner,id,kind,subject,reference,now);
}

export async function reportThread(q, id, reporter) {
  if (!validId(id)) return null;
  const report = await q('SELECT id,note,state,reporter,created_at AS time FROM moderation_reports WHERE id=? AND (? IS NULL OR reporter=?)',
    id,reporter,reporter).first();
  if (!report) return null;
  const {results} = await q('SELECT sender,body,created_at AS time FROM report_replies WHERE report_id=? ORDER BY seq DESC LIMIT 100',id).all();
  const {reporter: owner, ...details} = report;
  return {owner,details:{...details,replies:results.reverse()}};
}

export async function inboxApi(request, url, db, me, now, read) {
  const path = url.pathname, method = request.method;
  const q = (sql,...args) => db.prepare(sql).bind(...args);
  const addMessage = (owner,id,mode,author,peer,peerName,outgoing,body) =>
    q('INSERT INTO message_history(owner,id,mode,author,peer,peer_name,outgoing,body,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING',
      owner,id,mode,author,peer,peerName,outgoing,body,now);
  if (path === '/api/messages') {
    if (method === 'GET') {
      const {results} = await q(messagesSql,me.id).all();
      return json({messages:results.reverse()});
    }
    if (method === 'POST') {
      const {id,mode,author,body,outgoing} = await read(request,4096);
      const text = messageText(body,280);
      const name = outgoing === true ? me.name : messageText(author,30);
      if (!validId(id) || !['near','group'].includes(mode) || !text || !name || typeof outgoing !== 'boolean') return invalid();
      await addMessage(me.id,id,mode,name,null,null,+outgoing,text).run();
      return json({});
    }
  }
  if (path === '/api/dm' && method === 'POST') {
    const {id,target,body} = await read(request,4096);
    const text = messageText(body,280);
    if (!validId(id) || !validId(target) || target === me.id || !text) return invalid();
    const other = await q('SELECT id,name FROM users WHERE id=?',target).first();
    if (!other) return notFound();
    await db.batch([
      addMessage(me.id,id,'dm',me.name,target,other.name,1,text),
      q(`INSERT INTO message_history(owner,id,mode,author,peer,peer_name,outgoing,body,created_at)
        SELECT peer,id,'dm',author,owner,author,0,body,created_at FROM message_history
        WHERE owner=? AND id=? AND mode='dm' AND outgoing=1 AND peer=? AND body=?
        ON CONFLICT(owner,id) DO NOTHING`,me.id,id,target,text),
      q(`INSERT INTO notifications(owner,id,kind,subject,reference,created_at)
        SELECT peer,id,'dm',author,owner,created_at FROM message_history
        WHERE owner=? AND id=? AND mode='dm' AND outgoing=1 AND peer=? AND body=?
        ON CONFLICT(owner,id) DO NOTHING`,me.id,id,target,text)
    ]);
    const message = await q(`SELECT id,mode,author,peer,peer_name AS peerName,outgoing,body,created_at AS time
      FROM message_history WHERE owner=? AND id=? AND mode='dm' AND outgoing=1 AND peer=? AND body=?`,
      me.id,id,target,text).first();
    return message ? json({message}) : json({error:'メッセージはすでに送信されています。'},409);
  }
  if (path === '/api/notifications') {
    if (method === 'GET') {
      const {results} = await q(notificationsSql,me.id).all();
      return json({notifications:results});
    }
    if (method === 'PUT') {
      const {through,from=1} = await read(request,1024);
      if (!Number.isSafeInteger(through) || through < 1 || !Number.isSafeInteger(from) || from<1 || from>through) return invalid();
      await q('UPDATE notifications SET seen=1 WHERE owner=? AND seq BETWEEN ? AND ?',me.id,from,through).run();
      return json({});
    }
  }
  if (path === '/api/reports' && method === 'GET') {
    const {results} = await q('SELECT r.id,r.note,r.state,r.created_at AS time,u.name AS target FROM moderation_reports r LEFT JOIN users u ON u.id=r.target WHERE r.reporter=? ORDER BY r.created_at DESC LIMIT 100',me.id).all();
    return json({reports:results});
  }
  const id = /^\/api\/reports\/([^/]+)$/.exec(path)?.[1];
  if (id && ['GET','POST'].includes(method)) {
    const thread = await reportThread(q,id,me.id);
    if (!thread) return notFound();
    if (method === 'GET') return json(thread.details);
    const {body} = await read(request,4096);
    const text = messageText(body,400);
    if (!text) return invalid();
    await db.batch([
      q("INSERT INTO report_replies(report_id,sender,body,created_at) VALUES(?,'reporter',?,?)",id,text,now),
      q("UPDATE moderation_reports SET state='open' WHERE id=?",id)
    ]);
    return json({});
  }
  return null;
}
