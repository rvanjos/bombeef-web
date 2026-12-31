'use strict';
require('dotenv').config();
const pool=require('../lib/db');
const {registrarDiagnostico}=require('../lib/multiloja-diagnostico');
(async()=>{
 try{const r=await registrarDiagnostico(pool);if(!r||r.role?.superusuario||r.role?.bypass_rls||r.resumo.pendencias||r.resumo.cruzamentos||r.resumo.rls_inefetiva||r.resumo.erros_prova)process.exitCode=1;}
 finally{await pool.end();}
})();
