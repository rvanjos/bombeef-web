'use strict';

async function resumirPendenciasProprias(pool,usuario){
  const id=Number(usuario?.id),loja=Number(usuario?.lojaId);
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(loja)||loja<=0)throw Error('Identidade ou loja inválida');
  const {rows}=await pool.query(`
    WITH destinatario AS (
      SELECT f.id FROM funcionarios f
      LEFT JOIN usuarios u ON u.id=$1
      WHERE f.loja_id=$2 AND f.ativo=true AND COALESCE(f.freelancer,false)=false
        AND (f.usuario_id=$1 OR (f.usuario_id IS NULL AND u.email IS NOT NULL AND LOWER(f.email)=LOWER(u.email)))
      ORDER BY CASE WHEN f.usuario_id=$1 THEN 0 ELSE 1 END,f.id
      LIMIT 1
    )
    , estados AS (
      SELECT d.exige_confirmacao,
        CASE WHEN d.abrangencia='geral' THEN d.recebimentos->(f.id::text)->>'visualizado_em' IS NOT NULL ELSE d.visualizado_em IS NOT NULL END AS visto,
        CASE WHEN d.abrangencia='geral' THEN d.recebimentos->(f.id::text)->>'confirmado_em' IS NOT NULL ELSE d.confirmado_em IS NOT NULL END AS confirmado
      FROM rh_documentos_funcionario d
      JOIN destinatario f ON (f.id=d.funcionario_id OR d.abrangencia='geral')
      WHERE d.loja_id=$2 AND d.status='ativo'
    )
    SELECT COUNT(*) FILTER(WHERE NOT visto AND NOT confirmado)::int AS novos,
      COUNT(*) FILTER(WHERE visto AND exige_confirmacao AND NOT confirmado)::int AS aguardando_confirmacao,
      COUNT(*) FILTER(WHERE exige_confirmacao AND NOT confirmado)::int AS total_confirmacao
    FROM estados
  `,[id,loja]);
  const novos=Number(rows[0]?.novos||0),aguardando_confirmacao=Number(rows[0]?.aguardando_confirmacao||0);
  return {novos,aguardando_confirmacao,total:novos+aguardando_confirmacao,total_confirmacao:Number(rows[0]?.total_confirmacao||0)};
}
async function contarPendenciasProprias(pool,usuario){return (await resumirPendenciasProprias(pool,usuario)).total_confirmacao;}

async function garantirDocumentosGerais(pool){
  await pool.query(`
    DO $$
    BEGIN
      IF to_regclass('public.rh_documentos_funcionario') IS NULL THEN RETURN; END IF;
      PERFORM set_config('lock_timeout','10s',true);
      ALTER TABLE rh_documentos_funcionario
        ADD COLUMN IF NOT EXISTS abrangencia TEXT NOT NULL DEFAULT 'individual',
        ADD COLUMN IF NOT EXISTS recebimentos JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE rh_documentos_funcionario ALTER COLUMN funcionario_id DROP NOT NULL;
      IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='rh_documentos_funcionario'::regclass
                    AND conname='rh_documentos_destino_check') THEN
        ALTER TABLE rh_documentos_funcionario ADD CONSTRAINT rh_documentos_destino_check
          CHECK ((abrangencia='individual' AND funcionario_id IS NOT NULL)
              OR (abrangencia='geral' AND funcionario_id IS NULL AND tipo='outro'));
      END IF;
    END $$;
  `);
}

module.exports={contarPendenciasProprias,resumirPendenciasProprias,garantirDocumentosGerais};
