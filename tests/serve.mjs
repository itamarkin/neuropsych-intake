import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { resolve, extname } from 'node:path';
const root=process.cwd();
createServer((req,res)=>{
  const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  const file=resolve(root,'.'+pathname);
  if(!file.startsWith(root)){res.writeHead(403).end();return;}
  res.setHeader('Content-Type',extname(file)==='.html'?'text/html; charset=utf-8':'text/plain; charset=utf-8');
  createReadStream(file).on('error',()=>res.writeHead(404).end()).pipe(res);
}).listen(4173,'127.0.0.1');
