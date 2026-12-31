'use strict';
// Inventário estático: nunca conecta ao banco, não imprime valores de SQL.
const fs=require('node:fs'),path=require('node:path');
const root=path.join(__dirname,'..');
const ddl=/\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|INDEX|UNIQUE\s+INDEX|FUNCTION|POLICY|TRIGGER|SCHEMA|ROLE)|ALTER\s+(?:TABLE|ROLE|FUNCTION)|DROP\s+(?:TABLE|INDEX|POLICY|TRIGGER|FUNCTION|CONSTRAINT|ROLE))\b/gi;
const files=['server.js','scripts/start.js'];
for(const folder of ['routes','lib']){
 const walk=dir=>{for(const e of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())walk(p);else if(e.name.endsWith('.js'))files.push(p);}};
 walk(folder);
}
const findings=files.sort().map(file=>{
 const src=fs.readFileSync(path.join(root,file),'utf8');
 const lines=[...src.matchAll(ddl)].map(m=>({linha:src.slice(0,m.index).split('\n').length,tipo:m[0].replace(/\s+/g,' ').toUpperCase()}));
 return {arquivo:file,ocorrencias:lines.length,linhas:lines};
}).filter(f=>f.ocorrencias);
console.log(JSON.stringify({natureza:'inventario_estatico_heuristico',arquivos:findings.length,ocorrencias:findings.reduce((n,f)=>n+f.ocorrencias,0),findings},null,2));
