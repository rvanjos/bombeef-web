/**
 * AR Boutique de Carnes LTDA — CNPJ 46.237.080/0001-02
 * Sistema de Gestão Interna Bom Beef Valinhos
 * Uso exclusivo. Reprodução, cópia ou redistribuição proibidas.
 * © 2024-2025 AR Boutique de Carnes LTDA
 */
/**
 * routes/dre.js — M2: DRE & Classificador
 *
 * Rotas:
 *   GET  /api/dre/sessoes              → lista sessões
 *   GET  /api/dre/sessoes/:id          → carrega sessão
 *   POST /api/dre/salvar               → salva/atualiza sessão (upsert por mes_ref)
 *   DELETE /api/dre/sessoes/:id        → remove sessão
 *   POST /api/dre/import-extrato       → importa extrato bancário (XLSX/CSV/OFX)
 *   GET  /api/dre/relatorio/:mes       → gera relatório DRE estruturado
 *   GET  /api/dre/kpis                 → KPIs financeiros
 *   GET  /api/dre/categorias           → lista categorias DRE configuradas
 */

const express  = require('express');
const multer   = require('multer');
const XLSX     = require('xlsx');
const autenticar = require('../middleware/auth');
const DREFluxo = require('../public/js/dre-fluxo');
const {createHash}=require('node:crypto');
const {interpretarCaixaPdfV3}=require('../lib/cartao-caixa-pdf-v3');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: (parseInt(process.env.UPLOAD_MAX_MB) || 15) * 1024 * 1024 },
});

module.exports = function (pool, app) {
  const publish = (canal, dados) => {
    try { app?.locals?.ssePublish?.(canal, dados); } catch(_) {}
  };
  // Middleware: publica evento SSE automaticamente após mutações bem-sucedidas
  const autoPublish = (canal, tipo) => (req, res, next) => {
    const orig = res.json.bind(res);
    res.json = (body) => {
      if (body?.ok !== false && ['POST','PUT','DELETE','PATCH'].includes(req.method)) {
        publish(canal, { type: tipo });
      }
      return orig(body);
    };
    next();
  };
  const r = express.Router();
  // ── GET /categorias/publico — leitura aberta a todos os perfis autenticados ──
  // Necessário para que Boletos (gestor/caixa) popule o plano de contas na importação NF-e
  r.get('/categorias/publico', autenticar(), async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT grupo, subgrupo, label_exibicao, ordem FROM categorias_dre WHERE ativo=true ORDER BY grupo ASC, ordem ASC, subgrupo ASC`
      );
      res.json({ ok: true, data: rows });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  r.use(autenticar(['admin','financeiro','contabil']));

  // Perfil contabil: somente leitura — bloqueia qualquer escrita
  r.use((req, res, next) => {
    if (req.user?.perfil === 'contabil' && req.method !== 'GET') {
      return res.status(403).json({ ok: false, erro: 'Perfil contábil tem acesso somente leitura' });
    }
    next();
  });

  // ── Init tabelas ───────────────────────────────────────────────────────────
  // Lookup de fornecedores por CNPJ
  async function seedFornecedores(pool) {
    await pool.query(`
      INSERT INTO fornecedores_lookup (cnpj_num, cnpj, nome) VALUES
        ('34417914000174', '34.417.914/0001-74', '34.417.914 JHONATAS FELIPE SILVA ABRAO'),
        ('22873332000113', '22.873.332/0001-13', '3GX COMERCIO DE ALIMENTOS EIRELI'),
        ('51442471000190', '51.442.471/0001-90', '51 442 471 LEANDRO BURRALDON MARIANO ME'),
        ('30750648000146', '30.750.648/0001-46', 'A. F. TRANSPORTES EIRELI'),
        ('33189715000193', '33.189.715/0001-93', 'ACEZO COM. DE CARVO VEGETAL'),
        ('38239999000107', '38.239.999/0001-07', 'ADRIANA LEARDINE HENRIQUE 30716476894'),
        ('28835156000101', '28.835.156/0001-01', 'ADRIANA RODRIGUES DA SILVA TRANSPORTES - ME'),
        ('67434506000180', '67.434.506/0001-80', 'AEREO LESTE CARGAS E ENCOMENDAS LTDA'),
        ('31584187000141', '31.584.187/0001-41', 'AGNALDO APARECIDO PRESTES'),
        ('3289830000135', '32.89.830/0001-35', 'AGROTAN BRIQUETES LTDA'),
        ('10792120000203', '10.792.120/0002-03', 'AGROPECUARIA MFL LTDA'),
        ('12657682000199', '12.657.682/0001-99', 'ALL TIME - CONFECCOES EIRELI'),
        ('37823131000189', '37.823.131/0001-89', 'ALLEGRA COMERCIO DE ALIMENTOS LTDA'),
        ('22389802000178', '22.389.802/0001-78', 'ALPACK IND E COMER DE EMBAL E PAPEL'),
        ('43921948000192', '43.921.948/0001-92', 'ALMAFUERTE ALIMENTOS LTDA'),
        ('47387341000125', '47.387.341/0001-25', 'ALSSABAK COMERCIO E INDUSTRIA DE CARNES LTDA'),
        ('07526557008003', '07.526.557/0080-03', 'AMBEV S.A. - CDD CAMPINAS'),
        ('07526557010504', '07.526.557/0105-04', 'AMBEV S/A CDD - SAO PAULO'),
        ('44904635000199', '44.904.635/0001-99', 'ANNA CAROLINA ALONSO AGOSTINI DE SOUZA SANTANA'),
        ('33118792000152', '33.118.792/0001-52', 'APJ TRANSPORTES DE CARGAS EIRELI'),
        ('48547159000157', '48.547.159/0001-57', 'ARMAZEM SPECIALLI LTDA'),
        ('43621518000155', '43.621.518/0001-55', 'ATAIDES FRANCISCO BAPTISTA 16936245838'),
        ('41326688000181', '41.326.688/0001-81', 'ATELIE DAS MASSAS COMERCIO DE ALIMENTOS LTDA'),
        ('21602806000120', '21.602.806/0001-20', 'ATIMO BRASIL MARCENARIA E EMPREENDIMENTOS EIRELI'),
        ('46237080000102', '46.237.080/0001-02', 'ARTMILL ACESSORIOS LTDA EPP'),
        ('45047216000140', '45.047.216/0001-40', 'AUSBRA BOUTIQUE DE CARNES LTDA'),
        ('17574269000184', '17.574.269/0001-84', 'ALCALA MANUTENÇÃO E REPARAÇÃO DE PECAS LTDA'),
        ('46237080000147', '46.237.080/0001-47', 'BARRA MANSA COMÉRCIO DE CARNES E DEVERIADOS LTDA'),
        ('21980140000143', '21.980.140/0001-43', 'B C FELIX TRANSPORTES ME'),
        ('17801097000134', '17.801.097/0001-34', 'BELLA BUARQUE COMERCIO DE REFEICOES E DELIVERY LTDA'),
        ('17672730000131', '17.672.730/0001-31', 'BELLA BUARQUE PANIFICADORA E CONFEITARIA LTDA'),
        ('44659874000120', '44.659.874/0001-20', 'BRASEIRO IND E COM DE PROD LTDA'),
        ('48740351001722', '48.740.351/0017-22', 'BRASPRESS TRANSPORTES URGENTES'),
        ('48740351003695', '48.740.351/0036-95', 'BRASPRESS TRANSPORTES URGENTES LTDA'),
        ('09437474000170', '09.437.474/0001-70', 'BRAZILIAN DRINKS INDUSTRIA COMERCIO E EXPORTACAO LTDA'),
        ('47780123000156', '47.780.123/0001-56', 'BRUNO RAMIRES FERREIRA MACHADO 43004115816'),
        ('46237080000102', '46.237.080/0001-02', 'B2B - HOME23 COMERCIO'),
        ('01838723032592', '01.838.723/0325-92', 'BRF S.A.'),
        ('00923077000133', '00.923.077/0001-33', 'CALIMP IMP EXPORT LTDA'),
        ('01932232000221', '01.932.232/0002-21', 'CALLAMARYS INDUSTRIA E COMERCIO COSMETICOS SANEANTES EIRELI'),
        ('36098889000139', '36.098.889/0001-39', 'CARLIATTO COM E REP LTDA'),
        ('38331417000100', '38.331.417/0001-00', 'CAM TRANSPORTES LTDA'),
        ('04318616000166', '04.318.616/0001-66', 'CAMPO VERDE ALIMENTOS LTDA'),
        ('618585710000626', '61.858.571/00006-26', 'COMGAS'),
        ('30435064000186', '30.435.064/0001-86', 'CANTAGALLO PRODUTOS ALIMENTICIOS LTDA'),
        ('43811597000400', '43.811.597/0004-00', 'CARGOFRIO LOGISTICA E ARMAZENAMENTO LTDA - VALINHOS'),
        ('30583000000122', '30.583.000/0001-22', 'CARNEARIA LTDA'),
        ('10742363000156', '10.742.363/0001-56', 'CARRION LOGISTICA E TRANSPORTES LTDA'),
        ('54719042000106', '54.719.042/0001-06', 'CARVOARIA IPE LTDA'),
        ('53437566000141', '53.437.566/0001-41', 'SABORMOR INDUSTRIA E COMERCIO DE ALIMEN'),
        ('34577317000107', '34.577.317/0001-07', 'CX7 Comercio de Embalagens e Papelaria LTDA'),
        ('50326977000171', '50.326.977/0001-71', 'CASA DO PADEIRO'),
        ('03639618000194', '03.639.618/0001-94', 'CENTROSUL TRASNPORTES E LOGISTICA'),
        ('716804820000116', '71680482/00001-16', 'CICERO FERREIRA LIMA PARAPUA'),
        ('32666253000195', '32.666.253/0001-95', 'COMERCIAL SANTO ANTONIO DE MOGI MIRIM LTDA'),
        ('69158285000351', '69.158.285/0003-51', 'COMERCIAL TUDO EM CARNES LIMITADA'),
        ('00262286000183', '00.262.286/0001-83', 'COMERCIO DE FRIOS SERFRAN LTDA'),
        ('13039120000497', '13.039.120/0004-97', 'COMFRIO TRANSPORTES EIRELI'),
        ('83310441007553', '83.310.441/0075-53', 'COOPERATIVA CENTRAL AURORA ALIMENTOS'),
        ('16908690000111', '16.908.690/0001-11', 'CUCINA DELLO CHEF'),
        ('60795978000208', '60.795.978/0002-08', 'CACO COMERCIAL DE FRUTAS LTDA'),
        ('23415237000139', '23.415.237/0001-39', 'D & J TRANSPORTES LTDA'),
        ('23257609000146', '23.257.609/0001-46', 'D B TRANSPORTES LTDA ME'),
        ('11879837000179', '11.879.837/0001-79', 'DALE IND E COM DE ALIMENTOS LTDA'),
        ('39526289000112', '39.526.289/0001-12', 'DC COMPANY TRANSPORTES LTDA'),
        ('55113659000146', '55.113.659/0001-46', 'DE BRAGA PRODUTOS ALIMENTICIOS LTDA'),
        ('07043601000120', '07.043.601/0001-20', 'DECABRON'),
        ('08442327851', '084.423.278-51', 'DEUSDETE AILTA (FRETEIRO)'),
        ('39472173000148', '39.472.173/0001-48', 'DIEGO BURRALDON MARIANO TRANSPORTE RODOVIARIO UNIPESSOAL LTD'),
        ('24978869000173', '24.978.869/0001-73', 'DISTRIBUIDORA MIOTTO LTDA'),
        ('07790200000134', '07.790.200/0001-34', 'DMG PRODUTOS ALIMENTICIOS LTDA'),
        ('29637454000150', '29.637.454/0001-50', 'DOS TRANSPORTES LTDA'),
        ('30251539000184', '30.251.539/0001-84', 'DOUGLAS HENRIQUE DA SILVA ROCHA TRANSPORTES'),
        ('42634540000177', '42.634.540/0001-77', 'DORATO DOCES E SORVETES PREMIUM'),
        ('57622466000146', '57.622.466/0001-46', 'DISTRIBUIDORA DE CARNES  VALE DO MOGI IMP EXP LTDA'),
        ('57317133000103', '57.317.133/0001-03', 'DV3 SOLUCOES LOGISTICAS LTDA'),
        ('01754239001868', '01.754.239/0018-68', 'REFRIGERAÇÃO DUFRIO COMERCIO E IMPORTAÇÃO S.A'),
        ('46783432000117', '46.783.432/0001-17', 'EFRAIM TRANSPORTES'),
        ('42239824000169', '42.239.824/0001-69', 'ELGIDIO NUNES DA SILVA 14393623860'),
        ('31866183000156', '31.866.183/0001-56', 'ELSON HERLY DA SILVA 38804338873'),
        ('27470795000158', '27.470.795/0001-58', 'EMBUTIDOS SPECIALLI LTDA'),
        ('41471081000195', '41.471.081/0001-95', 'EMPORIO SPECIALLI LTDA'),
        ('46174884000100', '46.174.884/0001-00', 'EXPRESSO DE PRATA CARGAS LTDA'),
        ('46174884004601', '46.174.884/0046-01', 'EXPRESSO DE PRATA CARGAS LTDA'),
        ('26341222000161', '26.341.222/0001-61', 'EXPRESSO M-2000 LTDA'),
        ('00428307001917', '00.428.307/0019-17', 'EXPRESSO SAO MIGUEL LTDA'),
        ('00428307001240', '00.428.307/0012-40', 'EXPRESSO SAO MIGUEL LTDA'),
        ('00428307000198', '00.428.307/0001-98', 'EXPRESSO SAO MIGUEL LTDA'),
        ('35589759000136', '35.589.759/0001-36', 'ENCOVAC COMERCIO DE EMBALAGENS LTDA'),
        ('37180287000199', '37.180.287/0001-99', 'F LOG TRANSPORTES E SOLUCOES AUTOMOTIVAS'),
        ('26148313000185', '26.148.313/0001-85', 'FA DEFUMADOS EIRELI'),
        ('13619204000157', '13.619.204/0001-57', 'FAMPACK EMBALAGENS LTDA - EPP'),
        ('26128047000129', '26.128.047/0001-29', 'FENIX LOG - SOLUCOES LOGISTICAS'),
        ('23416516000117', '23.416.516/0001-17', 'FERNANDA DE MELO SILVA TRANSPORTES'),
        ('19483764000103', '19.483.764/0001-03', 'FERNANDA RODRIGUES NARCISO COMERCIO DE SALAMES'),
        ('33870288817', '338.702.888-17', 'FERNANDO NUNES DALL ACQUA'),
        ('10458829000196', '10.458.829/0001-96', 'FEVARI INDUSTRIA E COMERCIO DE CONFECCOES LTDA'),
        ('51531439000181', '51.531.439/0001-81', 'FALCAO SOBREMESSAS LTDA'),
        ('36226780000130', '36.226.780/0001-30', 'FABENE CIA DE ALIMENTOS LTDA'),
        ('15149275000169', '15.149.275/0001-69', 'FLAVIA RIBEIRO DOS SANTOS DE ANDRADA E SILVA'),
        ('09367315000146', '09.367.315/0001-46', 'FORT - TRANSPORTE E DISTRIBUIC'),
        ('68067446002463', '68.067.446/0024-63', 'FRIGOL S.A.'),
        ('68067446002110', '68.067.446/0021-10', 'FRIGOL S.A.'),
        ('37962897000144', '37.962.897/0001-44', 'FRIGORIFICO BDS FOODS LTDA'),
        ('44734044000110', '44.734.044/0001-10', 'FRIGORIFICO CANCIAN LTDA'),
        ('00896467000161', '00.896.467/0001-61', 'FRIGORIFICO COWPIG'),
        ('88728027000146', '88.728.027/0001-46', 'FRIGORIFICO SILVA INDUSTRIA E COMERCIO LTDA'),
        ('36295880001009', '36.295.880/0010-09', 'FRIGORIFICO HUMAITA LTDA'),
        ('25036392000501', '25.036.392/0005-01', 'FRONERI BRASIL DIST.DE SORV E CONG. LTDA'),
        ('00163222000125', '00.163.222/0001-25', 'FUTURA COMERCIAL TRADING LTDA'),
        ('18694478000105', '18.694.478/0001-05', 'FG7 COMERCIO E DISTRIBUIDORA DE BEBIDAS'),
        ('46237080000102', '46.237.080/0001-02', 'GARDEN FOODS DISTRIBUIDORA DE ALIMENTOS LTDS'),
        ('32533557000184', '32.533.557/0001-84', 'GEAUD DISTRIBUIDORA DE ALIMENTOS LTDA.'),
        ('42292415000126', '42.292.415/0001-26', 'GH1 LOGGI TRANSPORTES LTDA'),
        ('29512603000154', '29512603/0001-54', 'G.A.M. M. PIAIA COMERCIO DE BEBIDAS'),
        ('02294739000189', '02294739/0001-89', 'CL GERMANO EIRELI'),
        ('24312876000131', '24.312.876/0001-31', 'GRAULOG JPG LTDA - EPP'),
        ('03011776000103', '03.011.776/0001-03', 'GRILAZER INDUSTRIA E COMERCIO DE UTILIDADES D'),
        ('18293459000196', '18.293.459/0001-96', 'GUIDARA INDUSTRIA E COMERCIO DE ALIMENTOS EIRELI'),
        ('23441411000118', '23.441.411/0001-18', 'GUSTAVO MONTEIRO CARDOSO'),
        ('46237080000102', '46.237.080/0001-02', 'GF COMERCIO DE GELO LTDA'),
        ('44173629000109', '44.173.629/0001-09', 'HAUS10 COMERCIO DE BENS DE CONSUMO LTDA'),
        ('33400055000148', '33.400.055/0001-48', 'HL MARTINS TRANSPORTES LTDA'),
        ('49086478000175', '49.086.478/0001-75', 'HOLZDREW WOODWORK LTDA'),
        ('33630440000181', '33.630.440/0001-81', 'Helmavi Alimentos Ltda'),
        ('27854440000162', '27.854.440/0001-62', 'IFC - DISTR DE ALIMENTOS CONGELADOS LTDA'),
        ('32310478000104', '32.310.478/0001-04', 'ISABEL MARIA DA SILVA FRANCO 06695007802'),
        ('16950996000306', '16.950.996/0003-06', 'ISAVIC TRANSPORTE E ARMAZENAMENTO LTDA'),
        ('56603025000146', '56.603.025/0001-46', 'INOVE BOLSAS INDUSTRIAS E COMEERCIO LTDA'),
        ('17216114000176', '17216114/0001-76', 'IMPERIO DO CHURRASCO EIRELI'),
        ('39453707000199', '39.453.707/0001-99', 'J J S DE OLIVEIRA TRANSPORTES'),
        ('41149528000104', '41.149.528/0001-04', 'J R T TRANSPORTES'),
        ('20416098000170', '20.416.098/0001-70', 'J S FERREIRA TRANSPORTES E LOGISTICA'),
        ('35961132000164', '35.961.132/0001-64', 'J&A TRANSPORTES LTDA'),
        ('13294850000191', '13.294.850/0001-91', 'J.A COM. DE GEN. ALIM. E SERV. EIRELI'),
        ('12040186000191', '12.040.186/0001-91', 'JAML M.A.H SULEIMAN-PIMENTAS -ME'),
        ('51091656000106', '51.091.656/0001-06', 'JC BARBOSA TRANSPORTES DE CARGAS LTDA'),
        ('32649292000184', '32.649.292/0001-84', 'JOAO NUNES TRANSPORTES'),
        ('14618175877', '146.181.758-77', 'JORGE AUGUSTO CARRIEL'),
        ('23154251000126', '23.154.251/0001-26', 'JR TRANSPORTADORA EIRELI - ME'),
        ('20527393000101', '20.527.393/0001-01', 'KHALIL YEPES HOJEIJE E OUTROS'),
        ('00153705000300', '00.153.705/0003-00', 'KORIN AGROPECUARIA LTDA'),
        ('31038210000100', '31.038.210/0001-00', 'LAINE TRANSPORTE RODOVIARIO CARGAS LTDA'),
        ('03788359000163', '03.788.359/0001-63', 'LARADIN TRANSPORTES EIRELI'),
        ('58844424000112', '58.844.424/0001-12', 'LAGOA AZUL COM. E REPRESENTANT LTDA'),
        ('29331589000192', '29.331.589/0001-92', 'LABELBEER IND. E COM. DE ADESIVOS E ROT. LTDA'),
        ('41576807000154', '41.576.807/0001-54', 'LEONARDO MARQUES TRANSPORTES'),
        ('22333433000100', '22.333.433/0001-00', 'LETICIA FERREIRA DA SILVA SOARES'),
        ('12656321000128', '12.656.321/0001-28', 'LOG VISION TRANSP ROD CARG LTDA'),
        ('20674481000128', '20.674.481/0001-28', 'LOPES TRANSPORTES E SERVICOS LTDA'),
        ('28055653000197', '28.055.653/0001-97', 'LS SULEIMAN COZINHA INDUSTRIAL - ME'),
        ('33325748000113', '33.325.748/0001-13', 'LUIS CARLOS DE SOUZA TRANSPORTES'),
        ('48397349000135', '48.397.349/0001-35', 'LUIZ CARLOS FERREIRA DIAS'),
        ('22601812000125', '22.601.812/0001-25', 'LUIZ FERNANDO NUTTI 13088611844'),
        ('22368481000125', '22.368.481/0001-25', 'LURAGON TRANSPORTES EIRELI'),
        ('44739369000196', '44.739.369/0001-96', 'M L TRANSPORTES'),
        ('28521181000110', '28.521.181/0001-10', 'M. VIEIRA TRANSPORTES DE CARGAS EIRELI'),
        ('41188359000111', '41.188.359/0001-11', 'M.J. COMERCIO DE TEMPEROS E LATICINIOS EIRELI'),
        ('08602684000103', '08.602.684/0001-03', 'MASTER FOODS COMERCIO E IMPORT'),
        ('21114068000171', '21.114.068/0001-71', 'MADEIRAS PARA CHURRASCO PICA-PAU LTDA-ME'),
        ('47960950089785', '47.960.950/0897-85', 'MAGAZINE LUIZA S/A'),
        ('66003344000162', '66.003.344/0001-62', 'MANOEL QUINTANA RODRIGUES ME'),
        ('61515383000125', '61.515.383/0001-25', 'MARCEL ALIMENTOS LTDA'),
        ('18499175000150', '18.499.175/0001-50', 'MARCELO ALVES DE LIMA TRANSPORTES - EPP'),
        ('03853896000301', '03.853.896/0003-01', 'MARFRIG GLOBAL FOODS S.A.'),
        ('03853896004137', '03.853.896/0041-37', 'MARFRIG GLOBAL FOODS S.A.'),
        ('38255474854', '382.554.748-54', 'MARVIE TRANSPORTES E FACILITIES LTDA'),
        ('41534514000104', '41.534.514/0001-04', 'MATHEUS CARDOSO PINTO 11504728980'),
        ('48704879000189', '48.704.879/0001-89', 'MATHEUS DE SOUZA 47022315884'),
        ('07766358000179', '07.766.358/0001-79', 'MDG COMERCIO DE ALIMENTOS LTDA'),
        ('13752012000203', '13.752.012/0002-03', 'MDG TRANSPORTES LTDA ROTA 10'),
        ('67620377005183', '67.620.377/0051-83', 'MINERVA S A'),
        ('19759192000142', '19.759.192/0001-42', 'MIRANDA BOLSAS E ACESSORIOS EIRELI - EPP'),
        ('48588633000199', '48.588.633/0001-99', 'MISTER GELO COMERCIO DE GELO LTDA EPP'),
        ('19930193000108', '19.930.193/0001-08', 'MJ COMPANY - DISTRIBUIDORA DE ALIMENTOS EIRELI'),
        ('511876760000177', '51.187.676/00001-77', 'MM BOLD WOODS LTDA'),
        ('50066936000193', '50.066.936/0001-93', 'MMJD TRANSPORTES LTDA'),
        ('38266028000148', '38.266.028/0001-48', 'MONTEIRO FREITAS TRANSPORTES LTDA'),
        ('02360122000114', '02.360.122/0001-14', 'MOSCA LOGISTICA LTDA'),
        ('46237080000102', '46.237.080-0001-02', 'NOVA CAMPINAS DISTRIBUIDORA DE PRODUTOS ALIMETICIOS LTDA'),
        ('32474102000135', '32.474.102/0001-35', 'MV SOUZA TRANPORTES'),
        ('21942544000142', '21.942.544/0001-42', 'N F TRANSPORTES LTDA'),
        ('08142803000192', '08.142.803/0001-92', 'NOVA MIX INDL. E COML. DE ALIMENTOS LTDA.'),
        ('36009238000125', '36.009.238/0001-25', 'P R SANTOS TRANSPORT CARGAS LTDA'),
        ('11660951000294', '11.660.951/0002-94', 'PAMA COMERCIO DE GENEROS ALIMENTICIOS LTDA'),
        ('45787678000102', '45787678/0001-02', 'PREFEITURA DO MUNICIPIO DE VALINHOS'),
        ('26221058000159', '26.221.058/0001-59', 'PREMIUM DISTRIBUIDORA LTDA'),
        ('17283362000130', '17.283.362/0001-30', 'PRIME CATER COMERCIAL DE PROD. ALIMENTICIOS SA'),
        ('55895031000140', '55.895.031/0001-40', 'PRODUTOS ALIMENTICIOS CEFER LTDA'),
        ('26602883000101', '26.602.883/0001-01', 'PRONI ALIMENTOS LTDA'),
        ('52015955000116', '52.015.955/0001-16', 'Q´BRAZA COMÉRCIO DE CARVÃO VEGETAL LTDA - ME'),
        ('37629654000199', '37.629.654/0001-99', 'R F VIEIRA TRANSPORTES EIRELI'),
        ('42269668000189', '42.269.668/0001-89', 'R P FRIOS TRANSPORTES LTDA ME'),
        ('13929637000109', '13.929.637/0001-09', 'R&N TRANSPORTES DE ENCOMEDAS LTDA'),
        ('29157516000126', '29.157.516/0001-26', 'R. Q. DE BRITO'),
        ('35977523000177', '35.977.523/0001-77', 'RAQUEL REGINA R SALGUEIRO TRANSPORTES'),
        ('43523770000121', '43.523.770/0001-21', 'RBA TRANSPORTES'),
        ('25464928000158', '25.464.928/0001-58', 'RCS TRANSPORTES EIRELI'),
        ('00137998000170', '00.137.998/0001-70', 'R FERNANDEZ & CIA LTDA'),
        ('02780640000197', '02.780.640/0001-97', 'REAL COMERCIAL LTDA'),
        ('34797772000118', '34.797.772/0001-18', 'REI DOS CORDEIROS GRILL LTDA'),
        ('10466983000100', '10.466.983/0001-00', 'REITER TRANSP.E LOGISTICA LTDA'),
        ('12077062000180', '12.077.062/0001-80', 'RENATA FARHAT ME'),
        ('36646431000177', '36.646.431/0001-77', 'RENATO CONCIANI VILAS BOAS - ME'),
        ('20474467000180', '20.474.467/0001-80', 'RENTAI ALIMENTOS LTDA - ME'),
        ('38385804000129', '38.385.804/0001-29', 'RESILIENCIA TRANSPORTADORA E LOGISTICA LTDA'),
        ('00153269000108', '00.153.269/0001-08', 'RETHA MAXIMA EIRELI'),
        ('20239395000197', '20.239.395/0001-97', 'RHAYQUE GUSTAVO CORREA SIQUEIRA 43648923862'),
        ('21525319000100', '21.525.319/0001-00', 'ROCCA INDUSTRIA E COMERCIO DE ALIMENTOS LTDA'),
        ('06895037000101', '06.895.037/0001-01', 'RODOMASTER PIRACICABA LOGISTICA EIRELI'),
        ('13206664000153', '13.206.664/0001-53', 'RODOMAXLOG ARMAZENAGEM E LOGISTICA'),
        ('44914992001371', '44.914.992/0013-71', 'RODONAVES TRANSPORTES E ENCOMENDAS LTDA'),
        ('44914992003315', '44.914.992/0033-15', 'RODONAVES TRANSPORTES E ENCOMENDAS LTDA'),
        ('44914992000138', '44.914.992/0001-38', 'RODONAVES TRANSPORTES E ENCOMENDAS LTDA'),
        ('49487803000101', '49.487.803/0001-01', 'RODOPATRIA LOGISTICA LTDA'),
        ('19451038004287', '19.451.038/0042-87', 'RODOVIARIO CAMILO DOS SANTOS FILHO LTDA'),
        ('01920934000104', '01.920.934/0001-04', 'RODOVIARIO CRISMARA LTDA'),
        ('27822869000178', '27.822.869/0001-78', 'RODOXICO TRANSPORTES LTDA'),
        ('67567222000161', '67.567.222/0001-61', 'RONEI MAURICIO DIETRICH'),
        ('03906510000110', '03.906.510/0001-10', 'ROPI TRANSPORTES DE JORNAIS E REVISTAS L'),
        ('41033826000134', '41.033.826/0001-34', 'ROSA NOEMI SILVA COSTA MARTINS'),
        ('10350187000107', '10.350.187/0001-07', 'ROSSINI IND. COM. DE ALIMENTOS IND. LTDA'),
        ('10996444000506', '10.996.444/0005-06', 'RXM - JANDIRA'),
        ('10349430000177', '10.349.430/0001-77', 'SCHREIBER LOGISTICA LTDA'),
        ('2903131000199', '29.031.31/0001-99', 'Sam Wilson Alimentos LTDA'),
        ('37323339000139', '37.323.339/0001-39', 'SERGIO BARBOSA IGLESIAS 05512390856'),
        ('40082442000149', '40.082.442/0001-49', 'SILVIA SUELI PEREIRA LIMA 14754548809'),
        ('33777353000151', '33.777.353/0001-51', 'SIMPLE COMERCIO DE PRODUTOS ALIMENTICIOS LTDA'),
        ('33004476000150', '33.004.476/0001-50', 'SOUL CHEF PRODUTOS ALIMENTICIOS LTDA'),
        ('61186888001831', '61.186.888/0018-31', 'SPAL INDUSTRIA BRASILEIRA DE BEBIDAS S/A'),
        ('61186888018211', '61.186.888/0182-11', 'SPAL INDUSTRIA BRASILEIRA DE BEBIDAS S/A'),
        ('61186888009905', '61.186.888/0099-05', 'SPAL INDUSTRIA BRASILEIRA DE BEBIDAS S/A'),
        ('27591313000118', '27.591.313/0001-18', 'SPARTA ALIMENTOS LTDA'),
        ('25015283000176', '25.015.283/0001-76', 'SPECIALMEATS BUFFET LTDA'),
        ('17216489000136', '17.216.489/0001-36', 'SRL DE MORAES TRANSPORTES LTDA'),
        ('293109218540', '29310921854.0', 'Silvia Fernandes'),
        ('29686774000108', '29.686.774/0001-08', 'STEPPENWOOD & AVENTARE CO LTDA'),
        ('18171266000162', '18.171.266/0001-62', 'TAG DEL SOL TRANSPORTES LTDA'),
        ('08890381000133', '08.890.381/0001-33', 'TCE TRANSPORTES E LOGISTICA URGENTE'),
        ('01157555001852', '01.157.555/0018-52', 'TENDA ATACADO SA'),
        ('34989299000170', '34.989.299/0001-70', 'TOP-X FOODS PRODUTOS ALIMENTICIOS LTDA'),
        ('61652608000195', '61.652.608/0001-95', 'TRAMONTINA SUDESTE S.A.'),
        ('44373617000128', '44.373.617/0001-28', 'TRANS ALBUQUERQUE EPP'),
        ('02816931000198', '02.816.931/0001-98', 'TRANSJUB JUNDIAI TRANSPORTES LTDA'),
        ('67531772000120', '67.531.772/0001-20', 'TRANSLABAF TRANSPORTES RODOVIARIOS DE CARGA LTDA'),
        ('08708477000138', '08.708.477/0001-38', 'TRANSPORTADORA ARRIECHE DA SILVA LTDA'),
        ('00367894000586', '00.367.894/0005-86', 'TRANSPORTADORA REAL 94 LTDA'),
        ('73105595000113', '73.105.595/0001-13', 'TRANSPORTADORA REBECCHI LTDA'),
        ('00825011000100', '00.825.011/0001-00', 'TRANSPORTADORA VAB LTDA'),
        ('02930495000183', '02.930.495/0001-83', 'TRANSPORTES GUABEIRA LTDA ME'),
        ('00560156000127', '00.560.156/0001-27', 'TRANSPORTES GUAIANAZES LTDA ME'),
        ('49151483000114', '49.151.483/0001-14', 'TRANSPORTES IMEDIATO LTDA'),
        ('49151483000629', '49.151.483/0006-29', 'TRANSPORTES IMEDIATO LTDA EMBU'),
        ('31799878000162', '31.799.878/0001-62', 'TRANSPORTES J.P.G. LTDA'),
        ('58969676000178', '58.969.676/0001-78', 'TRANSPORTES KENTAK LTDA ME'),
        ('02191083000179', '02.191.083/0001-79', 'TRANSPORTES RIMASA LTDA ME'),
        ('48697715000171', '48.697.715/0001-71', 'TRANSPORTES RODOVIARIO MARIANO LTDA ME'),
        ('60174281000120', '60.174.281/0001-20', 'TRANSPORTES RONDONOPOLIS LTDA'),
        ('89823918001388', '89.823.918/0013-88', 'TRANSPORTES TRANSLOVATO LTDA'),
        ('39339778000165', '39.339.778/0001-65', 'VAGNER DONIZETE ALVES 27213252801'),
        ('27864219000195', '27.864.219/0001-95', 'VICTOR NOGUEIRA LABADESSA'),
        ('32310178000125', '32.310.178/0001-25', 'VILA BRAS COMERCIO DE REFEICOES E DELIVERY EIRELI'),
        ('30832515000119', '30.832.515/0001-19', 'VILA BRAS PANIFICADORA E CONFEITARIA EIRELI'),
        ('46681449000163', '46.681.449/0001-63', 'VISION LOG TRANSP RODO DE CARGAS LTDA'),
        ('26051578000160', '26.051.578/0001-60', 'VL TRANSPORTES LTDA - ME'),
        ('07162028000417', '07.162.028/0004-17', 'VPJ COMERCIO DE PRODUTOS ALIMENTICIOS LTDA'),
        ('41090301000130', '41.090.301/0001-30', 'WAGNER DOS SANTOS FERREIRA 24978174805'),
        ('11606343000173', '11,606,343/0001-73', 'FORTALEZA SANTA TERESINHA'),
        ('17524782000160', '17.524.782/0001-60', 'ZADOK LOG TRANSP COMERCIO LTDA ME'),
        ('64559589000238', '64.559.589/0002-38', 'WEW IMPORTAÇÃO E EXPORTACAO LTDA'),
        ('10688551000143', '10.688.551/0001-43', 'SR GRAFICA LTDA'),
        ('44635233000136', '44.635.233/0001-36', 'DAEV'),
        ('57189065000144', '57.189.065/0001-44', 'TOQUINHOS E CARVÃO LTDA'),
        ('28674985000150', '28.674.985/0001-50', 'CABANHA INTERLAGOS GOURMET LTDA'),
        ('62162243000345', '62.162.243/0003-45', 'INDUSTRIA E COMERCIO DE PRODUTOS ALIMENTICIOS CEPERA LTDA'),
        ('718898910000116', '71.889.891/00001-16', 'D.M.L COMUNICAÇÃO E SINALIZAÇÃO LTDA'),
        ('030631470000208', '03.063.147/00002-08', 'POLO AGENCIAMENTO PUBLICITARIO'),
        ('20415805000103', '20.415.805/0001-03', 'BONFA PAES ARTESANAIS LTDA'),
        ('36078911000189', '36078911/0001-89', 'RICAR IND COM DE EMBALAGENS E TRANSP GERAL LTDA'),
        ('23577462000252', '23.577.462/0002-52', 'VALLE FOODS COMERCIO DE PRODUTOS ALIMENTICIOS LTDA')
      ON CONFLICT (cnpj_num) DO UPDATE SET nome=EXCLUDED.nome
    `).catch(e => console.error('[dre] seed fornecedores:', e.message));
    console.log('[dre] fornecedores_lookup populado');
  }

  async function initTable() {
    // Tabela de fornecedores para lookup por CNPJ
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fornecedores_lookup (
        id        SERIAL PRIMARY KEY,
        cnpj_num  TEXT UNIQUE NOT NULL,
        cnpj      TEXT,
        nome      TEXT NOT NULL,
        categoria TEXT
      )
    `).catch(() => {});
    // Seed dos fornecedores (idempotente)
    const count = await pool.query(`SELECT COUNT(*) FROM fornecedores_lookup`).then(r => parseInt(r.rows[0].count)).catch(() => 0);
    if (count < 10) {
      await seedFornecedores(pool);
    }

    // O CNPJ da própria loja não é fornecedor. Movimentos com este documento
    // são tratados como transferência/movimentação própria.
    await pool.query(`DELETE FROM fornecedores_lookup WHERE cnpj_num='46237080000102'`).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS dre_sessoes (
        id            SERIAL PRIMARY KEY,
        mes_ref       TEXT NOT NULL,
        descricao     TEXT,
        dados_json    JSONB,
        usuario_id    INTEGER,
        criado_em     TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ DEFAULT NOW(),
        loja_id       INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        UNIQUE (loja_id, mes_ref, usuario_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dre_lancamentos (
        id            SERIAL PRIMARY KEY,
        sessao_id     INTEGER REFERENCES dre_sessoes(id) ON DELETE CASCADE,
        fonte         TEXT DEFAULT 'MANUAL',
        lancamento    TEXT NOT NULL,
        valor         NUMERIC(14,2) NOT NULL DEFAULT 0,
        data_lanc     TEXT,
        mes           TEXT,
        mes_caixa     TEXT,
        categoria     TEXT,
        grupo_dre     TEXT,
        ignorar       BOOLEAN DEFAULT false,
        boleto_id     INTEGER,
        usuario_id    INTEGER,
        criado_em     TIMESTAMPTZ DEFAULT NOW(),
        loja_id       INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `);
    // Controle do saldo inicial/real para conciliação do fluxo de caixa.
    // É patrimonial: nunca entra como receita/despesa do DRE.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dre_fluxo_saldo_controle (
        id                BIGSERIAL PRIMARY KEY,
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        data_inicio       DATE NOT NULL,
        saldo_inicial     NUMERIC(14,2) NOT NULL DEFAULT 0,
        saldo_real        NUMERIC(14,2),
        data_saldo_real   DATE,
        observacoes       TEXT,
        usuario_id        INTEGER,
        usuario_nome      TEXT,
        criado_em         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(loja_id)
      )
    `).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_fluxo_saldo_loja ON dre_fluxo_saldo_controle(loja_id)`).catch(()=>{});
    await pool.query(`ALTER TABLE dre_fluxo_saldo_controle ENABLE ROW LEVEL SECURITY`).catch(()=>{});
    await pool.query(`ALTER TABLE dre_fluxo_saldo_controle FORCE ROW LEVEL SECURITY`).catch(()=>{});
    await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON dre_fluxo_saldo_controle`).catch(()=>{});
    await pool.query(`
      CREATE POLICY bb_isolamento_loja ON dre_fluxo_saldo_controle
      USING (
        current_setting('app.bb_system', true)='1'
        OR (
          NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
          AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
        )
      )
      WITH CHECK (
        current_setting('app.bb_system', true)='1'
        OR (
          NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
          AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
        )
      )
    `).catch(()=>{});

    // Pontos de conferência do saldo real. Cada data registra uma fotografia
    // do banco e permite localizar em qual intervalo surgiu uma divergência.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dre_fluxo_conferencias (
        id              BIGSERIAL PRIMARY KEY,
        loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        data_ref        DATE NOT NULL,
        saldo_real      NUMERIC(14,2) NOT NULL,
        observacoes     TEXT,
        usuario_id      INTEGER,
        usuario_nome    TEXT,
        criado_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(loja_id, data_ref)
      )
    `).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_fluxo_conf_loja_data ON dre_fluxo_conferencias(loja_id,data_ref)`).catch(()=>{});
    // Migra primeiro o saldo real já informado no PR #123. Fazemos isso antes
    // de forçar RLS porque a inicialização do módulo não roda em contexto de loja.
    await pool.query(`
      INSERT INTO dre_fluxo_conferencias
        (loja_id,data_ref,saldo_real,observacoes,usuario_id,usuario_nome,criado_em,atualizado_em)
      SELECT loja_id,data_saldo_real,saldo_real,'Migrado do controle inicial',usuario_id,usuario_nome,NOW(),NOW()
      FROM dre_fluxo_saldo_controle
      WHERE saldo_real IS NOT NULL AND data_saldo_real IS NOT NULL
      ON CONFLICT(loja_id,data_ref) DO NOTHING
    `).catch(()=>{});
    await pool.query(`ALTER TABLE dre_fluxo_conferencias ENABLE ROW LEVEL SECURITY`).catch(()=>{});
    await pool.query(`ALTER TABLE dre_fluxo_conferencias FORCE ROW LEVEL SECURITY`).catch(()=>{});
    await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON dre_fluxo_conferencias`).catch(()=>{});
    await pool.query(`
      CREATE POLICY bb_isolamento_loja ON dre_fluxo_conferencias
      USING (
        current_setting('app.bb_system', true)='1'
        OR (
          NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
          AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
        )
      )
      WITH CHECK (
        current_setting('app.bb_system', true)='1'
        OR (
          NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
          AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
        )
      )
    `).catch(()=>{});

    // Garante colunas extras na dre_lancamentos
    for (const [col, def] of [
      ['fitid',       'TEXT'],
      ['razao_social','TEXT'],
      ['portador',    'TEXT'],
      ['mes_caixa',   'TEXT'],
      ['atualizado_em','TIMESTAMPTZ DEFAULT NOW()'],
    ]) {
      await pool.query(`ALTER TABLE dre_lancamentos ADD COLUMN IF NOT EXISTS ${col} ${def}`).catch(()=>{});
    }
    // Garante colunas de resultado calculado (para o Dashboard ler sem recalcular)
    for (const [col, def] of [
      ['res_receitas', 'NUMERIC(14,2)'],
      ['res_despesas', 'NUMERIC(14,2)'],
      ['res_cmv',      'NUMERIC(14,2)'],
      ['res_lucro_bruto', 'NUMERIC(14,2)'],
      ['res_lucro_op',    'NUMERIC(14,2)'],
      ['res_final',       'NUMERIC(14,2)'],
    ]) {
      await pool.query(`ALTER TABLE dre_sessoes ADD COLUMN IF NOT EXISTS ${col} ${def}`).catch(()=>{});
    }

    // Fechamento mensal formal: uma fotografia imutável por loja/mês.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dre_fechamentos (
        id                BIGSERIAL PRIMARY KEY,
        loja_id           INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        mes_ref           TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'ABERTO',
        sessao_id         INTEGER REFERENCES dre_sessoes(id),
        snapshot_json     JSONB,
        checklist_json    JSONB,
        fechado_por       INTEGER,
        fechado_por_nome  TEXT,
        fechado_em        TIMESTAMPTZ,
        reaberto_por      INTEGER,
        reaberto_por_nome TEXT,
        reaberto_em       TIMESTAMPTZ,
        motivo_reabertura TEXT,
        atualizado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(loja_id, mes_ref)
      )
    `).catch(()=>{});
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dre_fechamento_eventos (
        id            BIGSERIAL PRIMARY KEY,
        loja_id       INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        mes_ref       TEXT NOT NULL,
        evento        TEXT NOT NULL,
        usuario_id    INTEGER,
        usuario_nome  TEXT,
        justificativa TEXT,
        criado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_fech_loja_mes ON dre_fechamentos(loja_id,mes_ref)`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_fech_evt_loja_mes ON dre_fechamento_eventos(loja_id,mes_ref,criado_em DESC)`).catch(()=>{});
    for (const tabela of ['dre_fechamentos','dre_fechamento_eventos']) {
      await pool.query(`ALTER TABLE ${tabela} ENABLE ROW LEVEL SECURITY`).catch(()=>{});
      await pool.query(`ALTER TABLE ${tabela} FORCE ROW LEVEL SECURITY`).catch(()=>{});
      await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON ${tabela}`).catch(()=>{});
      await pool.query(`
        CREATE POLICY bb_isolamento_loja ON ${tabela}
        USING (
          current_setting('app.bb_system', true)='1'
          OR (
            NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
            AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
          )
        )
        WITH CHECK (
          current_setting('app.bb_system', true)='1'
          OR (
            NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
            AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
          )
        )
      `).catch(()=>{});
    }

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_lanc_fitid ON dre_lancamentos(fitid) WHERE fitid IS NOT NULL`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_sessoes_mes  ON dre_sessoes(mes_ref)`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_lanc_sessao  ON dre_lancamentos(sessao_id)`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dre_lanc_mes     ON dre_lancamentos(mes)`).catch(()=>{});

    // ── Tabela de controle de faturas de cartão ─────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cartao_faturas (
        id                 SERIAL PRIMARY KEY,
        cartao             TEXT NOT NULL,
        bandeira           TEXT,
        competencia        TEXT NOT NULL,
        vencimento         DATE,
        valor_total        NUMERIC(14,2),
        qtd_itens          INTEGER DEFAULT 0,
        status             TEXT DEFAULT 'IMPORTADA',
        arquivo_nome       TEXT,
        hash_arquivo       TEXT,
        fatura_id_ref      TEXT,
        possivel_duplicidade BOOLEAN DEFAULT false,
        sessao_id          INTEGER,
        usuario_id         INTEGER,
        importado_em       TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em      TIMESTAMPTZ DEFAULT NOW(),
        loja_id            INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(()=>{});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS cartao_fatura_itens (
        id              SERIAL PRIMARY KEY,
        fatura_id       INTEGER REFERENCES cartao_faturas(id) ON DELETE CASCADE,
        data_compra     TEXT,
        descricao       TEXT,
        valor           NUMERIC(14,2),
        categoria_dre   TEXT,
        portador        TEXT,
        criado_em       TIMESTAMPTZ DEFAULT NOW(),
        loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id)
      )
    `).catch(()=>{});

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cf_competencia ON cartao_faturas(competencia)`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cfi_fatura ON cartao_fatura_itens(fatura_id)`).catch(()=>{});

    // Sprint 6.7-C: novas colunas para deduplicação
    await pool.query(`ALTER TABLE cartao_faturas ADD COLUMN IF NOT EXISTS hash_fatura TEXT`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_faturas ADD COLUMN IF NOT EXISTS situacao TEXT DEFAULT 'NORMAL'`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_faturas ADD COLUMN IF NOT EXISTS log_json JSONB DEFAULT '[]'`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_faturas ADD COLUMN IF NOT EXISTS data_pagamento DATE`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_faturas ADD COLUMN IF NOT EXISTS usuario_pagamento INTEGER`).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cf_status ON cartao_faturas(status)`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_fatura_itens ADD COLUMN IF NOT EXISTS hash_item TEXT`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_fatura_itens ADD COLUMN IF NOT EXISTS removido BOOLEAN DEFAULT false`).catch(()=>{});
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cf_hash_loja ON cartao_faturas(loja_id,hash_fatura) WHERE hash_fatura IS NOT NULL`).catch(()=>{});
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cfi_hash ON cartao_fatura_itens(fatura_id, hash_item) WHERE hash_item IS NOT NULL`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_fatura_itens ADD COLUMN IF NOT EXISTS descricao_norm TEXT`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_fatura_itens ADD COLUMN IF NOT EXISTS dados_json JSONB`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cartao_classificacao_regras (
        id BIGSERIAL PRIMARY KEY,
        loja_id INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        chave_norm TEXT NOT NULL,
        descricao_exemplo TEXT,
        categoria_dre TEXT,
        ambiguo BOOLEAN NOT NULL DEFAULT false,
        usos INTEGER NOT NULL DEFAULT 0,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(loja_id,chave_norm)
      )
    `).catch(()=>{});
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_cartao_regras_loja_cat ON cartao_classificacao_regras(loja_id,categoria_dre)`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_classificacao_regras ENABLE ROW LEVEL SECURITY`).catch(()=>{});
    await pool.query(`ALTER TABLE cartao_classificacao_regras FORCE ROW LEVEL SECURITY`).catch(()=>{});
    await pool.query(`DROP POLICY IF EXISTS bb_isolamento_loja ON cartao_classificacao_regras`).catch(()=>{});
    await pool.query(`
      CREATE POLICY bb_isolamento_loja ON cartao_classificacao_regras
      USING (
        current_setting('app.bb_system', true)='1'
        OR (
          NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
          AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
        )
      )
      WITH CHECK (
        current_setting('app.bb_system', true)='1'
        OR (
          NULLIF(current_setting('app.loja_id', true),'') IS NOT NULL
          AND loja_id = NULLIF(current_setting('app.loja_id', true),'')::INTEGER
        )
      )
    `).catch(()=>{});

    // Agrupamento manual de cartão: cartões adicionais (corporativo — cada
    // pessoa tem o próprio número, mas cai numa fatura única com vencimento
    // único) aparecem como "cartão" separado na grade até o usuário apontar a
    // qual cartão principal eles pertencem. "chave" é o texto bruto de
    // cartao_faturas.cartao/bandeira daquele grupo (identifica sem precisar
    // adivinhar padrão), "grupo_id" é o destino (ex: 'itau_novo').
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cartao_apelido_mapa (
        chave           TEXT NOT NULL,
        grupo_id        TEXT NOT NULL,
        grupo_label     TEXT,
        atualizado_em   TIMESTAMPTZ DEFAULT NOW(),
        loja_id         INTEGER NOT NULL DEFAULT bb_loja_padrao() REFERENCES lojas(id),
        UNIQUE(loja_id, chave)
      )
    `).catch(()=>{});


    // Limpa duplicatas de categorias NAO_OPER que foram inseridas em deploys anteriores
    await pool.query(`
      DELETE FROM categorias_dre
      WHERE id NOT IN (
        SELECT MIN(id) FROM categorias_dre
        WHERE grupo = 'NAO_OPER'
        GROUP BY subgrupo
      )
      AND grupo = 'NAO_OPER'
    `).catch(()=>{});

    // Migração: Retirada Sócio deve estar no grupo OUTROS (após resultado),
    // não em OUTRAS (despesas operacionais) — corrige distorção no Lucro Operacional
    await pool.query(`
      UPDATE categorias_dre
      SET grupo = 'OUTROS'
      WHERE subgrupo ILIKE '%retirada%s%cio%'
        AND grupo = 'OUTRAS'
    `).catch(()=>{});
    // Também garante que 'Enviado Rafael Vieira Dos Anjos' fique em OUTROS
    await pool.query(`
      UPDATE categorias_dre
      SET grupo = 'OUTROS'
      WHERE subgrupo ILIKE '%enviado%anjos%'
        AND grupo NOT IN ('OUTROS','NAO_OPER')
    `).catch(()=>{});

    // Garante categorias não-operacionais no banco (sem duplicar)
    for (const [grupo, subgrupo, ordem] of [
      ['NAO_OPER', 'Transferência entre contas', 1],
      ['NAO_OPER', 'Pagamento de Cartão', 2],
    ]) {
      // Verifica se já existe antes de inserir
      const exists = await pool.query(
        `SELECT id FROM categorias_dre WHERE grupo=$1 AND subgrupo=$2 LIMIT 1`,
        [grupo, subgrupo]
      ).catch(()=>({rows:[]}));
      if (!exists.rows.length) {
        await pool.query(
          `INSERT INTO categorias_dre (grupo, subgrupo, label_exibicao, ordem) VALUES ($1,$2,$2,$3)`,
          [grupo, subgrupo, ordem]
        ).catch(()=>{});
      }
    }
    // Não excluir sessões automaticamente durante a inicialização. Versões antigas
    // podem pertencer a usuários diferentes e servem como histórico de recuperação.
  }
  initTable().catch(e => console.error('[dre] initTable:', e.message));

  // ── GET /categorias ────────────────────────────────────────────────────────
  r.get('/categorias', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM categorias_dre WHERE ativo=true ORDER BY grupo ASC, ordem ASC, subgrupo ASC`
      );
      res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /cartao-classificacao/regras — memória recorrente da loja ─────────
  r.get('/cartao-classificacao/regras', async (req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId);
      await _backfillRegrasCartaoLoja(lojaId);
      const {rows}=await pool.query(`
        SELECT chave_norm,descricao_exemplo,categoria_dre,ambiguo,usos,atualizado_em
        FROM cartao_classificacao_regras
        WHERE loja_id=$1
        ORDER BY ambiguo ASC,usos DESC,atualizado_em DESC
        LIMIT 1000
      `,[lojaId]);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── POST /categorias — cria nova categoria ─────────────────────────────────
  r.post('/categorias', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    const { grupo, subgrupo, label_exibicao, ordem } = req.body;
    if (!grupo || !subgrupo) return res.status(400).json({ ok: false, erro: 'grupo e subgrupo obrigatórios' });
    try {
      const { rows } = await pool.query(
        `INSERT INTO categorias_dre (grupo, subgrupo, label_exibicao, ordem)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [grupo, subgrupo, label_exibicao || subgrupo, parseInt(ordem) || 0]
      );
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── PUT /categorias/:id — atualiza categoria ───────────────────────────────
  r.put('/categorias/:id', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    const { grupo, subgrupo, label_exibicao, ordem } = req.body;
    try {
      await pool.query(
        `UPDATE categorias_dre SET grupo=$1, subgrupo=$2, label_exibicao=$3, ordem=$4 WHERE id=$5`,
        [grupo, subgrupo, label_exibicao || subgrupo, parseInt(ordem) || 0, parseInt(req.params.id)]
      );
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── DELETE /categorias/:id — desativa categoria ────────────────────────────
  r.delete('/categorias/:id', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    try {
      await pool.query(`UPDATE categorias_dre SET ativo=false WHERE id=$1`, [parseInt(req.params.id)]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /kpis ──────────────────────────────────────────────────────────────
  r.get('/kpis', async (req, res) => {
    try {
      const mes = req.query.mes || (() => {
        const d = new Date();
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      })();

      // Busca sessão do mês
      const { rows: sessoes } = await pool.query(
        `SELECT id, dados_json FROM dre_sessoes WHERE mes_ref = $1 ORDER BY atualizado_em DESC LIMIT 1`,
        [mes]
      );

      // Busca meta do mês
      const { rows: metas } = await pool.query(
        `SELECT faturamento_meta, faturamento_real FROM metas WHERE mes = $1 LIMIT 1`,
        [mes]
      );

      let receitas = 0, despesas = 0, resultado = 0;

      if (sessoes.length && sessoes[0].dados_json) {
        const dados = sessoes[0].dados_json;
        const txs = dados.transactions || [];
        for (const t of txs) {
          if (t.ignorar) continue;
          const v = parseFloat(t.valor || 0);
          if (v > 0) receitas += v;
          else despesas += Math.abs(v);
        }
        resultado = receitas - despesas;
      }

      const meta = metas[0] || {};
      res.json({
        ok: true, data: {
          mes,
          receitas,
          despesas,
          resultado,
          margemBruta: receitas > 0 ? ((resultado / receitas) * 100).toFixed(1) : '0.0',
          faturamentoMeta: parseFloat(meta.faturamento_meta || 0),
          faturamentoReal: parseFloat(meta.faturamento_real || receitas || 0),
        }
      });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /sessoes ───────────────────────────────────────────────────────────
  r.get('/sessoes', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 50;
      const { rows } = await pool.query(`
        SELECT id, mes_ref, descricao, criado_em, atualizado_em,
               jsonb_array_length(dados_json->'transactions') AS total_lancamentos
        FROM dre_sessoes
        ORDER BY atualizado_em DESC
        LIMIT $1
      `, [limit]);
      res.json({ ok: true, data: rows });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /sessoes-completas — uma chamada para carga inicial do DRE ─────────
  // Evita 1 + N requisições ao abrir o módulo.
  r.get('/sessoes-completas', async (req, res) => {
    try {
      const limit=Math.min(Math.max(parseInt(req.query.limit)||24,1),60);
      const lojaId=Number(req.user?.lojaId);
      const {rows}=await pool.query(`
        SELECT * FROM (
          SELECT DISTINCT ON (mes_ref) id,mes_ref,descricao,dados_json,criado_em,atualizado_em,
                 res_receitas,res_despesas,res_cmv,res_lucro_bruto,res_lucro_op,res_final
          FROM dre_sessoes WHERE loja_id=$1
          ORDER BY mes_ref,atualizado_em DESC,id DESC
        ) recentes
        ORDER BY atualizado_em DESC
        LIMIT $2
      `,[lojaId,limit]);
      res.json({ok:true,data:rows});
    } catch(e) { res.status(500).json({ok:false,erro:e.message}); }
  });

  function _isoData(v) {
    if(!v) return null;
    if(v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0,10);
    const s=String(v);
    const m=s.match(/^(\d{4}-\d{2}-\d{2})/);
    if(m) return m[1];
    const d=new Date(v);
    return Number.isNaN(d.getTime())?null:d.toISOString().slice(0,10);
  }
  function _dataTxIso(t) {
    return _isoData(t?.data||t?.date||t?.data_lanc||t?.dataLanc);
  }
  function _normFluxo(v) {
    return String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim().toUpperCase();
  }
  function _assinaturaExataMov(t) {
    return [
      _dataTxIso(t)||'SEM_DATA',
      Number(t?.valor||0).toFixed(2),
      _normFluxo(t?.lancamento||t?.descricao||''),
      _normFluxo(t?.razaoSocial||t?.fornecedor||t?.portador||'')
    ].join('|');
  }
  function _resumoTx(t) {
    return {
      id:t?.id??null, fitid:t?.fitid||null, data:_dataTxIso(t),
      valor:Number(t?.valor||0),
      descricao:String(t?.lancamento||t?.descricao||'Sem descrição'),
      fornecedor:String(t?.razaoSocial||t?.fornecedor||t?.portador||''),
      categoria:String(t?.categoria||''),
      banco:String(t?.banco||''),
      contaBancaria:String(t?.contaBancaria||''),
      ignorar:!!t?.ignorar
    };
  }
  function _contaFluxo(t) {
    const conta=String(t?.contaBancaria||'').trim();
    if(conta) return conta;
    const banco=_normFluxo(t?.banco);
    const bankId=String(t?.bankId||'').replace(/^0+/,'');
    if(banco==='PAGBANK'||bankId==='290'||/^[0-9A-F]{8}-[0-9A-F]{4}-[1-5][0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/.test(_normFluxo(t?.fitid))) {
      return 'PagBank · '+String(t?.acctId||'43333819-1');
    }
    if(banco==='ITAU'||bankId==='341') return 'Itaú · '+String(t?.acctId||'conta principal');
    return 'Itaú · conta principal';
  }
  function _ehSaldoInformativo(t) {
    if(t?.saldoInformativo==='abertura'||t?.saldoInformativo==='fechamento') return t.saldoInformativo;
    const txt=_normFluxo([t?.lancamento,t?.memo,t?.razaoSocial,t?.fornecedor].filter(Boolean).join(' '));
    if(/SALDO TOTAL DISPONIVEL DIA/.test(txt)) return 'fechamento';
    if(/SALDO ANTERIOR/.test(txt)) return 'abertura';
    return null;
  }
  async function _movimentosBanco(lojaId) {
    const {rows}=await pool.query(`
      SELECT dados_json
      FROM (
        SELECT dados_json,mes_ref,atualizado_em,id,
               ROW_NUMBER() OVER(PARTITION BY mes_ref ORDER BY atualizado_em DESC,id DESC) rn
        FROM dre_sessoes
        WHERE loja_id=$1 AND dados_json IS NOT NULL
      ) s
      WHERE rn=1
    `,[Number(lojaId)]);

    const todos=[],saldosReais=[];
    for(const row of rows){
      for(const t of extrairTransacoes(row.dados_json)){
        const fonte=String(t?.fonte||'').toUpperCase();
        if(!['EXTRATO','OFX'].includes(fonte)) continue;
        const valor=Number(t?.valor||0);
        if(!Number.isFinite(valor)||Math.abs(valor)<0.005) continue;
        const tipoSaldo=_ehSaldoInformativo(t);
        if(tipoSaldo){
          const data=_dataTxIso(t);
          if(data) saldosReais.push({
            conta:_contaFluxo(t),data,saldo:Number(valor.toFixed(2)),tipo:tipoSaldo,
            descricao:String(t?.lancamento||t?.memo||tipoSaldo)
          });
          continue;
        }
        todos.push(t);
      }
    }

    // FITID é identidade bancária forte: repetições com o mesmo FITID são
    // reimportação confirmada e entram uma única vez no saldo esperado.
    const fitids=new Map(), canon=[], duplicidades=[];
    const semFitid=[];
    for(const t of todos){
      const fitid=_normFluxo(t?.fitid);
      if(!fitid){semFitid.push(t);continue;}
      if(!fitids.has(fitid)){fitids.set(fitid,t);canon.push(t);}
      else {
        const existente=fitids.get(fitid);
        let g=duplicidades.find(x=>x.chave==='FITID:'+fitid);
        if(!g){g={chave:'FITID:'+fitid,tipo:'FITID repetido',confianca:'confirmada',itens:[_resumoTx(existente)]};duplicidades.push(g);}
        g.itens.push(_resumoTx(t));
      }
    }
    canon.push(...semFitid);

    // Sem FITID não removemos do saldo: duas operações iguais podem ser reais.
    // Apenas sinalizamos assinaturas exatas para investigação.
    const exatas=new Map();
    for(const t of semFitid){
      const k=_assinaturaExataMov(t);
      if(!exatas.has(k)) exatas.set(k,[]);
      exatas.get(k).push(t);
    }
    for(const [k,g] of exatas){
      if(g.length<2) continue;
      duplicidades.push({
        chave:'EXATA:'+k.slice(0,180),tipo:'Mesmo dia, valor e descrição',confianca:'possível',
        itens:g.map(_resumoTx)
      });
    }

    canon.sort((a,b)=>String(_dataTxIso(a)||'9999').localeCompare(String(_dataTxIso(b)||'9999')));
    return {
      movimentos:canon,
      saldosReais,
      duplicidades,
      invalidos:canon.filter(t=>!_dataTxIso(t)).map(_resumoTx),
      ignorados:canon.filter(t=>t?.ignorar).map(_resumoTx),
      semCategoria:canon.filter(t=>!String(t?.categoria||'').trim()).map(_resumoTx)
    };
  }
  function _datasEntre(inicio,fim) {
    const out=[],d=new Date(inicio+'T12:00:00Z'),f=new Date(fim+'T12:00:00Z');
    while(d<=f){out.push(d.toISOString().slice(0,10));d.setUTCDate(d.getUTCDate()+1);}
    return out;
  }
  function _pertenceContaDiaria(t,conta) {
    const atual=_contaFluxo(t);
    if(atual===conta) return true;
    // Migração lógica: lançamentos Itaú importados antes de BANKID/ACCTID eram
    // salvos como "Itaú · conta principal". Quando a conta real já foi
    // identificada pelo OFX, esses lançamentos legados pertencem à mesma conta.
    return String(conta).startsWith('Itaú · ')
      && conta!=='Itaú · conta principal'
      && atual==='Itaú · conta principal';
  }
  function _montarDiarioConta(banco,conta,de,ate,baseCfg=null,conferencias=[]) {
    const dataBase=_isoData(baseCfg?.data_inicio);
    const inicioCalculo=dataBase && dataBase<de ? dataBase : de;
    const movs=banco.movimentos.filter(t=>_pertenceContaDiaria(t,conta) && _dataTxIso(t)>=inicioCalculo && _dataTxIso(t)<=ate);
    const saldos=banco.saldosReais.filter(s=>s.conta===conta && s.data>=inicioCalculo && s.data<=ate);
    const porDiaMov=new Map(),abertura=new Map(),fechamento=new Map(),fonteFechamento=new Map();

    for(const t of movs){
      const d=_dataTxIso(t);if(!porDiaMov.has(d))porDiaMov.set(d,[]);porDiaMov.get(d).push(t);
    }
    for(const s of saldos){
      if(s.tipo==='abertura') abertura.set(s.data,s.saldo);
      else {fechamento.set(s.data,s.saldo);fonteFechamento.set(s.data,'OFX');}
    }
    // Saldos reais informados manualmente também fecham o dia.
    for(const cf of conferencias){
      const d=_isoData(cf?.data_ref);
      if(!d||d<inicioCalculo||d>ate) continue;
      fechamento.set(d,Number(cf.saldo_real));
      fonteFechamento.set(d,'Informado');
    }

    const dias=[];
    let saldoBase=(dataBase===inicioCalculo && baseCfg?.saldo_inicial!=null)
      ? Number(baseCfg.saldo_inicial) : null;

    for(const data of _datasEntre(inicioCalculo,ate)){
      const itens=porDiaMov.get(data)||[];
      if(abertura.has(data)) saldoBase=Number(abertura.get(data));
      // A base cadastrada representa o saldo de abertura da data inicial.
      if(dataBase===data && baseCfg?.saldo_inicial!=null) saldoBase=Number(baseCfg.saldo_inicial);

      let entradas=0,saidas=0;
      const saldoAbertura=saldoBase;
      let saldoCorrente=saldoBase;
      const detalhes=itens.map(t=>{
        const v=Number(t.valor||0);
        if(v>0)entradas+=v; else saidas+=Math.abs(v);
        const texto=_normFluxo([t?.lancamento,t?.memo,t?.razaoSocial,t?.fornecedor].filter(Boolean).join(' '));
        const pareceSaida=/\b(PAGAMENTO|PAGAMENTOS|PIX ENVIADO|TED ENVIADA|DOC ENVIADO|DEBITO|BOLETO|TARIFA|SAQUE)\b/.test(texto);
        const pareceEntrada=/\b(PIX RECEBIDO|TED RECEBIDA|DOC RECEBIDO|RECEBIMENTO|RECEBIMENTOS|CREDITO)\b/.test(texto);
        const sinalSuspeito=(v>0&&pareceSaida)||(v<0&&pareceEntrada);
        const antes=saldoCorrente;
        const depois=antes==null?null:Number((antes+v).toFixed(2));
        saldoCorrente=depois;
        return {
          ..._resumoTx(t),
          conta:_contaFluxo(t),
          transferencia_interna:_normFluxo(t?.categoria)==='TRANSFERENCIA ENTRE CONTAS',
          natureza:v>=0?'ENTRADA':'SAIDA',
          saldo_antes:antes,
          saldo_depois:depois,
          sinal_suspeito:sinalSuspeito,
          alerta_sinal:sinalSuspeito
            ? (v>0?'Texto indica possível saída, mas valor está positivo':'Texto indica possível entrada, mas valor está negativo')
            : null
        };
      });
      const saldoEsperado=saldoBase==null?null:Number((saldoBase+entradas-saidas).toFixed(2));
      const saldoReal=fechamento.has(data)?Number(fechamento.get(data)):null;
      const diferenca=saldoReal==null||saldoEsperado==null?null:Number((saldoReal-saldoEsperado).toFixed(2));
      if(data>=de) dias.push({
        data,
        saldo_abertura:saldoAbertura,
        entradas:Number(entradas.toFixed(2)),
        saidas:Number(saidas.toFixed(2)),
        saldo_esperado:saldoEsperado,
        saldo_real:saldoReal,
        saldo_real_fonte:saldoReal==null?null:fonteFechamento.get(data)||'OFX',
        diferenca,
        movimentos:detalhes
      });
      // O saldo real fecha o dia e é a base mais confiável para o próximo.
      saldoBase=saldoReal!=null?saldoReal:saldoEsperado;
    }
    return dias;
  }

  function _somarPeriodo(movs,inicio,fim,incluirInicio=true){
    let entradas=0,saidas=0,qtd=0;
    for(const t of movs){
      const data=_dataTxIso(t);
      if(!data) continue;
      if(incluirInicio ? data<inicio : data<=inicio) continue;
      if(data>fim) continue;
      if(_normFluxo(t?.categoria)==='TRANSFERENCIA ENTRE CONTAS') continue;
      const v=Number(t?.valor||0);
      qtd++;
      if(v>0) entradas+=v; else saidas+=Math.abs(v);
    }
    return {entradas:Number(entradas.toFixed(2)),saidas:Number(saidas.toFixed(2)),qtd};
  }
  function _duplicidadesPeriodo(lista,inicio,fim,incluirInicio=true){
    return lista.filter(g=>{
      const datas=(g.itens||[]).map(i=>i.data).filter(Boolean);
      return datas.some(data=>(incluirInicio?data>=inicio:data>inicio)&&data<=fim);
    });
  }
  async function _montarConciliacaoFluxo(lojaId) {
    const [{rows:cfgRows},{rows:confRows},banco]=await Promise.all([
      pool.query(`
        SELECT data_inicio,saldo_inicial,observacoes,usuario_id,usuario_nome,atualizado_em
        FROM dre_fluxo_saldo_controle WHERE loja_id=$1 LIMIT 1
      `,[lojaId]),
      pool.query(`
        SELECT id,data_ref,saldo_real,observacoes,usuario_id,usuario_nome,criado_em,atualizado_em
        FROM dre_fluxo_conferencias WHERE loja_id=$1 ORDER BY data_ref ASC,id ASC
      `,[lojaId]),
      _movimentosBanco(lojaId)
    ]);
    const cfg=cfgRows[0]||null;
    if(!cfg) return {config:null,conferencias:[],resumo:null,suspeitas:{duplicidades:banco.duplicidades,invalidos:banco.invalidos,ignorados:banco.ignorados,sem_categoria:banco.semCategoria}};

    const dataInicio=_isoData(cfg.data_inicio);
    const saldoInicial=Number(cfg.saldo_inicial||0);
    const conferencias=confRows.map(r=>({...r,data_ref:_isoData(r.data_ref),saldo_real:Number(r.saldo_real)}))
      .filter(r=>r.data_ref&&r.data_ref>=dataInicio);
    const timeline=[];
    let prevData=dataInicio, prevDiff=0;
    for(let i=0;i<conferencias.length;i++){
      const cf=conferencias[i];
      const acumulado=_somarPeriodo(banco.movimentos,dataInicio,cf.data_ref,true);
      const periodo=_somarPeriodo(banco.movimentos,prevData,cf.data_ref,i===0);
      const saldoEsperado=saldoInicial+acumulado.entradas-acumulado.saidas;
      const diferenca=cf.saldo_real-saldoEsperado;
      const dups=_duplicidadesPeriodo(banco.duplicidades,prevData,cf.data_ref,i===0);
      timeline.push({
        ...cf,
        saldo_esperado:Number(saldoEsperado.toFixed(2)),
        diferenca:Number(diferenca.toFixed(2)),
        variacao_divergencia:Number((diferenca-prevDiff).toFixed(2)),
        intervalo_inicio:prevData,
        entradas_periodo:periodo.entradas,
        saidas_periodo:periodo.saidas,
        movimentos_periodo:periodo.qtd,
        duplicidades_periodo:dups.length
      });
      prevData=cf.data_ref; prevDiff=diferenca;
    }
    const hoje=new Date().toISOString().slice(0,10);
    const fim=timeline.length?timeline[timeline.length-1].data_ref:hoje;
    const acumulado=_somarPeriodo(banco.movimentos,dataInicio,fim,true);
    const ultimo=timeline[timeline.length-1]||null;
    return {
      config:{
        ...cfg,data_inicio:dataInicio,saldo_inicial:saldoInicial,
        atualizado_em:cfg.atualizado_em
      },
      conferencias:timeline,
      resumo:{
        data_inicio:dataInicio,
        data_fim:fim,
        saldo_inicial:saldoInicial,
        entradas:acumulado.entradas,
        saidas:acumulado.saidas,
        saldo_esperado:Number((saldoInicial+acumulado.entradas-acumulado.saidas).toFixed(2)),
        saldo_real:ultimo?ultimo.saldo_real:null,
        diferenca:ultimo?ultimo.diferenca:null,
        movimentos:acumulado.qtd,
        ultima_conferencia:ultimo?ultimo.data_ref:null
      },
      suspeitas:{
        duplicidades:banco.duplicidades.slice(0,60),
        invalidos:banco.invalidos.slice(0,60),
        ignorados:banco.ignorados.slice(0,60),
        sem_categoria:banco.semCategoria.slice(0,60)
      }
    };
  }

  // Compatibilidade com a primeira versão do PR #123.
  r.get('/fluxo-saldo', async (req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId);
      const conc=await _montarConciliacaoFluxo(lojaId);
      const ultimo=conc.conferencias[conc.conferencias.length-1]||null;
      res.json({ok:true,data:conc.config?{
        ...conc.config,
        saldo_real:ultimo?.saldo_real??null,
        data_saldo_real:ultimo?.data_ref??null
      }:null,calculo:conc.resumo});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // Salva somente a base patrimonial. Se vier saldo_real, também cria/atualiza
  // um ponto de conferência para manter compatibilidade com a tela antiga.
  r.put('/fluxo-saldo', autoPublish('dre','dre_fluxo_saldo_atualizado'), async (req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId);
      const dataInicio=_isoData(req.body?.data_inicio);
      if(!dataInicio) return res.status(400).json({ok:false,erro:'Informe a data inicial'});
      const saldoInicial=Number(req.body?.saldo_inicial);
      if(!Number.isFinite(saldoInicial)) return res.status(400).json({ok:false,erro:'Saldo inicial inválido'});
      const obs=String(req.body?.observacoes||'').trim().slice(0,1000)||null;
      const nome=req.user?.nome||req.user?.usuario||req.user?.email||null;
      await pool.query(`
        INSERT INTO dre_fluxo_saldo_controle
          (loja_id,data_inicio,saldo_inicial,observacoes,usuario_id,usuario_nome,criado_em,atualizado_em)
        VALUES($1,$2,$3,$4,$5,$6,NOW(),NOW())
        ON CONFLICT(loja_id) DO UPDATE SET
          data_inicio=EXCLUDED.data_inicio,saldo_inicial=EXCLUDED.saldo_inicial,
          observacoes=EXCLUDED.observacoes,usuario_id=EXCLUDED.usuario_id,
          usuario_nome=EXCLUDED.usuario_nome,atualizado_em=NOW()
      `,[lojaId,dataInicio,saldoInicial,obs,req.user?.id||null,nome]);

      const saldoRealRaw=req.body?.saldo_real;
      if(saldoRealRaw!==null&&saldoRealRaw!==undefined&&saldoRealRaw!==''){
        const saldoReal=Number(saldoRealRaw);
        const dataReal=_isoData(req.body?.data_saldo_real)||new Date().toISOString().slice(0,10);
        if(!Number.isFinite(saldoReal)) return res.status(400).json({ok:false,erro:'Saldo real inválido'});
        if(dataReal<dataInicio) return res.status(400).json({ok:false,erro:'A data do saldo real não pode ser anterior à data inicial'});
        await pool.query(`
          INSERT INTO dre_fluxo_conferencias(loja_id,data_ref,saldo_real,usuario_id,usuario_nome,criado_em,atualizado_em)
          VALUES($1,$2,$3,$4,$5,NOW(),NOW())
          ON CONFLICT(loja_id,data_ref) DO UPDATE SET saldo_real=EXCLUDED.saldo_real,
            usuario_id=EXCLUDED.usuario_id,usuario_nome=EXCLUDED.usuario_nome,atualizado_em=NOW()
        `,[lojaId,dataReal,saldoReal,req.user?.id||null,nome]);
      }
      const conc=await _montarConciliacaoFluxo(lojaId);
      res.json({ok:true,data:conc.config,calculo:conc.resumo,conciliacao:conc});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/fluxo-diario', async(req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId);
      const [banco,{rows:cfgRows},{rows:confRows}]=await Promise.all([
        _movimentosBanco(lojaId),
        pool.query(`
          SELECT data_inicio,saldo_inicial,observacoes,atualizado_em
          FROM dre_fluxo_saldo_controle WHERE loja_id=$1 LIMIT 1
        `,[lojaId]),
        pool.query(`
          SELECT id,data_ref,saldo_real,observacoes,atualizado_em
          FROM dre_fluxo_conferencias WHERE loja_id=$1 ORDER BY data_ref ASC,id ASC
        `,[lojaId])
      ]);
      const cfg=cfgRows[0]||null;
      const dataInicio=_isoData(cfg?.data_inicio);
      const contas=[...new Set([
        ...banco.movimentos.map(_contaFluxo),
        ...banco.saldosReais.map(s=>s.conta)
      ])].filter(Boolean).sort();

      // Vincula o saldo inicial legado à conta Itaú real identificada pelo OFX.
      // Só usa a conta virtual "Itaú · conta principal" quando ainda não existe
      // nenhuma conta Itaú identificada na base.
      const contaItauReal=contas.find(x=>String(x).startsWith('Itaú · ') && x!=='Itaú · conta principal')||null;
      const contaBase=contaItauReal || 'Itaú · conta principal';
      if(cfg && !contas.includes(contaBase)) contas.unshift(contaBase);

      if(!contas.length) return res.json({ok:true,contas:[],conta:null,de:null,ate:null,dias:[]});

      const solicitada=String(req.query.conta||'');
      const conta=contas.includes(solicitada)
        ? solicitada
        : (cfg && contas.includes(contaBase) ? contaBase : contas[0]);
      const datas=[
        ...banco.movimentos.filter(t=>_pertenceContaDiaria(t,conta)).map(_dataTxIso),
        ...banco.saldosReais.filter(s=>s.conta===conta).map(s=>s.data),
        ...confRows.map(r=>_isoData(r.data_ref)),
        dataInicio
      ].filter(Boolean).sort();
      if(!datas.length) return res.json({ok:true,contas,conta,de:null,ate:null,dias:[]});
      const deReq=_isoData(req.query.de),ateReq=_isoData(req.query.ate);
      const de=deReq||(dataInicio||datas[0]);
      const ate=ateReq||datas[datas.length-1];
      const baseDaConta=(cfg && conta===contaBase)?cfg:null;
      const confDaConta=(cfg && conta===contaBase)?confRows:[];
      const dias=_montarDiarioConta(banco,conta,de,ate,baseDaConta,confDaConta);
      const divergentes=dias.filter(d=>d.diferenca!=null&&Math.abs(d.diferenca)>0.05).length;
      res.json({ok:true,contas,conta,de,ate,dias,resumo:{
        dias:dias.length,
        com_saldo_real:dias.filter(d=>d.saldo_real!=null).length,
        com_saldo_ofx:dias.filter(d=>d.saldo_real_fonte==='OFX').length,
        com_saldo_informado:dias.filter(d=>d.saldo_real_fonte==='Informado').length,
        divergentes,
        ultima_diferenca:[...dias].reverse().find(d=>d.diferenca!=null)?.diferenca??null
      }});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.get('/fluxo-conciliacao', async(req,res)=>{
    try{
      const conc=await _montarConciliacaoFluxo(Number(req.user?.lojaId));
      res.json({ok:true,...conc});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/fluxo-conferencias', autoPublish('dre','dre_fluxo_conferencia_atualizada'), async(req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId);
      const dataRef=_isoData(req.body?.data_ref);
      const saldoReal=Number(req.body?.saldo_real);
      if(!dataRef) return res.status(400).json({ok:false,erro:'Informe a data do saldo real'});
      if(!Number.isFinite(saldoReal)) return res.status(400).json({ok:false,erro:'Saldo real inválido'});
      const {rows:base}=await pool.query(`SELECT data_inicio FROM dre_fluxo_saldo_controle WHERE loja_id=$1 LIMIT 1`,[lojaId]);
      if(!base.length) return res.status(409).json({ok:false,erro:'Configure primeiro a data e o saldo inicial'});
      const dataInicio=_isoData(base[0].data_inicio);
      if(dataRef<dataInicio) return res.status(400).json({ok:false,erro:'A conferência não pode ser anterior à data inicial'});
      const obs=String(req.body?.observacoes||'').trim().slice(0,1000)||null;
      const nome=req.user?.nome||req.user?.usuario||req.user?.email||null;
      await pool.query(`
        INSERT INTO dre_fluxo_conferencias
          (loja_id,data_ref,saldo_real,observacoes,usuario_id,usuario_nome,criado_em,atualizado_em)
        VALUES($1,$2,$3,$4,$5,$6,NOW(),NOW())
        ON CONFLICT(loja_id,data_ref) DO UPDATE SET
          saldo_real=EXCLUDED.saldo_real,observacoes=EXCLUDED.observacoes,
          usuario_id=EXCLUDED.usuario_id,usuario_nome=EXCLUDED.usuario_nome,atualizado_em=NOW()
      `,[lojaId,dataRef,saldoReal,obs,req.user?.id||null,nome]);
      const conc=await _montarConciliacaoFluxo(lojaId);
      res.json({ok:true,...conc});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.delete('/fluxo-conferencias/:id', autoPublish('dre','dre_fluxo_conferencia_atualizada'), async(req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId),id=Number(req.params.id);
      if(!Number.isInteger(id)||id<=0) return res.status(400).json({ok:false,erro:'Conferência inválida'});
      const {rowCount}=await pool.query(`DELETE FROM dre_fluxo_conferencias WHERE loja_id=$1 AND id=$2`,[lojaId,id]);
      if(!rowCount) return res.status(404).json({ok:false,erro:'Conferência não encontrada'});
      const conc=await _montarConciliacaoFluxo(lojaId);
      res.json({ok:true,...conc});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── GET /sessoes/:id ───────────────────────────────────────────────────────
  r.get('/sessoes/:id(*)', async (req, res) => {
    try {
      const raw = decodeURIComponent(req.params.id);
      const isNum = /^\d+$/.test(raw);
      const lojaId=Number(req.user?.lojaId);
      const query = isNum
        ? `SELECT * FROM dre_sessoes WHERE id = $1 AND loja_id=$2`
        : `SELECT * FROM dre_sessoes WHERE mes_ref = $1 AND loja_id=$2 ORDER BY atualizado_em DESC LIMIT 1`;
      const { rows } = await pool.query(query, [isNum ? parseInt(raw) : raw, lojaId]);
      if (!rows.length) return res.status(404).json({ ok: false, erro: 'Sessão não encontrada' });
      res.json({ ok: true, data: rows[0] });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── espelharLancamentos — DESABILITADO ───────────────────────────────────
  // Causava N queries por save esgotando o pool de conexões
  // Os dados ficam salvos no dados_json da sessão (fonte primária)
  async function espelharLancamentos(sessaoId, transacoes) {
    return; // no-op
  }

  // Helper: extrai array de transações de qualquer formato (string, objeto, array)
  function extrairTransacoes(dados) {
    if (!dados) return [];
    // PostgreSQL JSONB já retorna objeto JS — não precisa de JSON.parse
    const obj = typeof dados === 'string' ? (() => { try { return JSON.parse(dados); } catch(_){ return []; } })() : dados;
    if (Array.isArray(obj)) return obj;
    if (obj && Array.isArray(obj.transactions)) return obj.transactions;
    return [];
  }


  function nomeUsuario(req) {
    return req.user?.nome || req.user?.usuario || req.user?.email || 'Usuário';
  }

  async function estadoFechamento(mes, lojaId) {
    const { rows } = await pool.query(
      `SELECT * FROM dre_fechamentos WHERE loja_id=$1 AND mes_ref=$2 LIMIT 1`, [Number(lojaId), mes]
    );
    return rows[0] || null;
  }

  async function bloquearSeFechado(mes, lojaId) {
    const f = await estadoFechamento(mes, lojaId);
    return !!(f && String(f.status).toUpperCase()==='FECHADO');
  }

  function dataIsoValida(v) {
    const s=String(v||'').slice(0,10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  }

  function diffDias(a,b) {
    const da=dataIsoValida(a), db=dataIsoValida(b);
    if(!da||!db) return 9999;
    return Math.abs((new Date(da+'T12:00:00')-new Date(db+'T12:00:00'))/86400000);
  }

  function fornecedorTx(t) {
    return String(t?.razaoSocial||t?.fornecedor||t?.portador||t?.boletoFornecedor||'').trim().toUpperCase();
  }

  function normDre(v) {
    return String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ').trim().toUpperCase();
  }

  function chaveDuplicidadeGrupo(grupo) {
    const lista=(Array.isArray(grupo)?grupo:[]).filter(Boolean);
    const mes=lista.map(t=>t?.mes||t?.mesCaixa||'').find(Boolean)||'';
    const ids=lista.map(t=>String(t?.id==null?'':t.id)).filter(Boolean).sort();
    return ('DUP|'+mes+'|'+ids.join('~')).slice(0,220);
  }

  function analiseTransacoesSessao(txs) {
    const ativos=DREFluxo.deduplicar(Array.isArray(txs)?txs:[]).fontes.filter(t=>!t?.ignorar);
    const semCategoria=ativos.filter(t=>!String(t?.categoria||'').trim());
    const extratos=ativos.filter(t=>['EXTRATO','OFX'].includes(String(t?.fonte||'').toUpperCase()));
    const duplicidades=[];
    const idsEmDuplicidade=new Set();
    const assinaturas=new Set();

    const registrarGrupo=(grupo,motivo,confianca)=>{
      const unicos=Array.from(new Map(grupo.map(t=>[String(t?.id??''),t])).values()).filter(Boolean);
      if(unicos.length<2) return;
      if(unicos.some(t=>!dataIsoValida(t.data)||!Number.isFinite(Number(t.valor))))return;
      if(new Set(unicos.map(t=>JSON.stringify([t.loja_id||'',DREFluxo.escopoBanco(t),dataIsoValida(t.data),Math.round(Number(t.valor)*100)]))).size!==1)return;
      if(new Set(unicos.map(t=>String(t.fitid||'').trim()).filter(Boolean)).size>1)return;
      const assinatura=unicos.map(t=>String(t?.id??'')).sort().join('|');
      if(!assinatura||assinaturas.has(assinatura)) return;
      assinaturas.add(assinatura);
      unicos.forEach(t=>idsEmDuplicidade.add(String(t?.id??'')));
      duplicidades.push({
        chave:chaveDuplicidadeGrupo(unicos),motivo,confianca,
        ids:unicos.map(t=>String(t?.id??'')),
        valor:Math.abs(Number(unicos[0]?.valor||0))
      });
    };

    const porFitid=new Map();
    for(const t of extratos){
      if(!t?.fitid)continue;
      const fitid=JSON.stringify([t.loja_id||'',DREFluxo.escopoBanco(t),String(t.fitid).trim(),dataIsoValida(t.data),Math.round(Number(t.valor)*100)]);
      if(!porFitid.has(fitid)) porFitid.set(fitid,[]);
      porFitid.get(fitid).push(t);
    }
    porFitid.forEach(g=>registrarGrupo(g,'Mesmo identificador bancário (FITID)','confirmada'));

    const porExata=new Map();
    for(const t of extratos){
      const chave=[
        t.loja_id||'',DREFluxo.escopoBanco(t),
        dataIsoValida(t?.data)||String(t?.data||''),
        Math.round(Number(t?.valor||0)*100),
        normDre(t?.lancamento||t?.descricao||''),
        fornecedorTx(t)
      ].join('|');
      if(!porExata.has(chave)) porExata.set(chave,[]);
      porExata.get(chave).push(t);
    }
    porExata.forEach(g=>registrarGrupo(g,'Mesma data, valor, descrição e fornecedor','provável'));

    let pagamentosParecidos=0;
    for(let i=0;i<extratos.length;i++){
      const a=extratos[i], av=Math.abs(Number(a?.valor||0)), af=fornecedorTx(a);
      if(!av || idsEmDuplicidade.has(String(a?.id??''))) continue;
      for(let j=i+1;j<extratos.length;j++){
        const b=extratos[j], bv=Math.abs(Number(b?.valor||0)), bf=fornecedorTx(b);
        if(idsEmDuplicidade.has(String(b?.id??''))) continue;
        if(Math.abs(av-bv)>0.01 || af!==bf || diffDias(a?.data,b?.data)>3) continue;
        pagamentosParecidos++;
      }
    }

    const pagFaturaSemVinculo=ativos.filter(t=>{
      const cat=String(t?.categoria||'').trim();
      if(!['Pagamento de Fatura CC','Pagamento de Cartão'].includes(cat)) return false;
      return !(t?.faturaCC||t?.vinculadoFaturaCC||t?.cartaoFaturaRef||t?.cartao_fatura_id);
    });
    return {
      ativos,semCategoria,extratos,duplicidades,pagamentosParecidos,
      valorSemCategoria:semCategoria.reduce((s,t)=>s+Math.abs(Number(t?.valor||0)),0),
      pagFaturaSemVinculo,
      valorPagFaturaSemVinculo:pagFaturaSemVinculo.reduce((s,t)=>s+Math.abs(Number(t?.valor||0)),0),
    };
  }

  async function pendenciasFluxoMes(txs,lojaId,mes){
    // Uma compra parcelada e o pagamento da fatura podem estar em sessões distintas.
    const {rows}=await pool.query(`SELECT DISTINCT ON (mes_ref) dados_json FROM dre_sessoes
      WHERE loja_id=$1 ORDER BY mes_ref,atualizado_em DESC,id DESC`,[Number(lojaId)]);
    const porId=new Map();
    for(const sessao of rows)for(const t of extrairTransacoes(sessao.dados_json))porId.set(DREFluxo.identidade(t),t);
    for(const t of txs)porId.set(DREFluxo.identidade(t),t);
    return DREFluxo.resolver([...porId.values()],'comp').pendencias.filter(p=>p.mes===mes||p.mesCaixa===mes);
  }

  async function checklistFechamento(mes, lojaId) {
    const lid=Number(lojaId);
    const sessaoQ = await pool.query(
      `SELECT id,dados_json,atualizado_em,res_receitas,res_despesas,res_cmv,res_lucro_bruto,res_lucro_op,res_final
         FROM dre_sessoes WHERE loja_id=$1 AND mes_ref=$2 ORDER BY atualizado_em DESC LIMIT 1`, [lid,mes]
    );
    const sessao=sessaoQ.rows[0]||null;
    const txs=sessao?extrairTransacoes(sessao.dados_json):[];
    const a=analiseTransacoesSessao(txs);
    let duplicidadesValidadas=new Set();
    try {
      const {rows:decisoes}=await pool.query(
        `SELECT chave FROM dre_conferencia_decisoes
          WHERE loja_id=$1 AND mes_ref=$2 AND tipo='DUPLICIDADE'
            AND status IN ('VALIDADO','CORRIGIDO')`,[lid,mes]
      );
      duplicidadesValidadas=new Set(decisoes.map(d=>String(d.chave)));
    } catch(e) {
      // A tabela é criada pela Conferência v2. Se ainda não existir, não há decisões anteriores.
      if(e.code!=='42P01') console.warn('[dre/checklist] decisões de duplicidade:',e.message);
    }
    const fluxoPendencias=await pendenciasFluxoMes(txs,lid,mes);
    const duplicidadesPendentes=a.duplicidades.filter(g=>!duplicidadesValidadas.has(String(g.chave)));

    const [mmStr, yyyyStr] = String(mes).split('/');
    const mm=parseInt(mmStr), yy=parseInt(yyyyStr);
    const [faturamento, boletos, prevVencidos] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS n,COALESCE(SUM(fat_bruto),0) AS fat FROM faturamento_periodos WHERE loja_id=$1 AND TO_CHAR(data_inicio,'MM/YYYY')=$2`,[lid,mes]),
      pool.query(`SELECT COUNT(*) AS n FROM boletos WHERE loja_id=$1 AND mes_competencia=$2 AND origem='nfe'`,[lid,mes]),
      pool.query(`SELECT COUNT(*) AS n,COALESCE(SUM(ABS(valor)),0) AS total FROM boletos
                   WHERE loja_id=$1 AND status='avencer' AND vencimento < CURRENT_DATE - INTERVAL '30 days'
                     AND (mes_competencia=$2 OR TO_CHAR(vencimento::date,'MM/YYYY')=$2)`,[lid,mes]),
    ]);
    const nFat=Number(faturamento.rows[0]?.n||0), fat=Number(faturamento.rows[0]?.fat||0);
    const nBol=Number(boletos.rows[0]?.n||0);
    const nPrev=Number(prevVencidos.rows[0]?.n||0), vlPrev=Number(prevVencidos.rows[0]?.total||0);
    const itens=[
      {id:'sessao',label:'DRE salvo',ok:!!sessao,valor:sessao?'Atualizado '+new Date(sessao.atualizado_em).toLocaleString('pt-BR'):'Não salvo',urgente:!sessao},
      {id:'extrato',label:'Extrato bancário importado',ok:a.extratos.length>0,valor:a.extratos.length+' lançamento(s)',urgente:a.extratos.length===0},
      {id:'faturamento',label:'Faturamento importado',ok:nFat>0,valor:nFat?('R$ '+fat.toLocaleString('pt-BR',{minimumFractionDigits:2})):'Não importado',urgente:nFat===0},
      {id:'nfe',label:'NF-e/Boletos do mês',ok:nBol>0,valor:nBol+' NF-e',urgente:false},
      {id:'fluxo_cartao',label:'Classificação e detalhamento das faturas',ok:fluxoPendencias.length===0,valor:fluxoPendencias.length+' pendência(s)',urgente:fluxoPendencias.length>0},
      {id:'classificacao',label:'Lançamentos sem categoria',ok:a.semCategoria.length===0,valor:a.semCategoria.length?(`${a.semCategoria.length} · R$ ${a.valorSemCategoria.toLocaleString('pt-BR',{minimumFractionDigits:2})}`):'Todos classificados',urgente:a.semCategoria.length>0},
      {id:'duplicatas',label:'Reimportações/duplicidades não resolvidas',ok:duplicidadesPendentes.length===0,
       valor:duplicidadesPendentes.length
         ? (duplicidadesPendentes.length+' grupo(s) · '+duplicidadesPendentes.filter(g=>g.confianca==='confirmada').length+' confirmado(s)')
         : 'Nenhuma pendência',
       urgente:duplicidadesPendentes.length>0},
      {id:'parecidos',label:'Pagamentos parecidos para revisão',ok:a.pagamentosParecidos===0,
       valor:a.pagamentosParecidos? a.pagamentosParecidos+' par(es) suspeito(s)':'Nenhum',urgente:false},
      {id:'cartoes',label:'Pagamentos de cartão sem vínculo',ok:a.pagFaturaSemVinculo.length===0,valor:a.pagFaturaSemVinculo.length?(`${a.pagFaturaSemVinculo.length} · R$ ${a.valorPagFaturaSemVinculo.toLocaleString('pt-BR',{minimumFractionDigits:2})}`):'Todos vinculados',urgente:a.pagFaturaSemVinculo.length>0},
      {id:'prev_vencidos',label:'Boletos vencidos >30 dias',ok:nPrev===0,valor:nPrev?(`${nPrev} · R$ ${vlPrev.toLocaleString('pt-BR',{minimumFractionDigits:2})}`):'Nenhum',urgente:nPrev>0},
    ];
    return {mes,sessao,txs,analise:a,itens,pronto:itens.filter(i=>i.urgente&&!i.ok).length===0};
  }

  // ── Merge de transações — deduplicação por FITID ─────────────────────────
  // Preserva classificações existentes, adiciona novos lançamentos
  function mergeTransacoes(existentes, novos) {
    if (!Array.isArray(existentes)) existentes = [];
    if (!Array.isArray(novos)) return existentes;

    // Índice dos existentes por FITID
    const porFitid = {};
    for (const t of existentes) {
      if (['EXTRATO','OFX'].includes(t.fonte)&&t.fitid) porFitid[DREFluxo.identidade(t)] = t;
    }

    // Hash para lançamentos sem FITID
    function hashSemFitid(t) {
      return DREFluxo.identidade(t);
    }
    const porHash = {};
    for (const t of existentes) {
      if (!t.fitid) porHash[hashSemFitid(t)] = t;
    }

    // Começa com existentes mas atualiza com novos que têm classificação
    // REGRA: novo com categoria > existente sem categoria (preserva classificações feitas)
    const resultado = [...existentes];
    let novosAdicionados = 0, atualizados = 0, duplicatasIgnoradas = 0;

    const correspondencias=DREFluxo.compararImportacao(existentes,novos);
    for (const [indice,t] of novos.entries()) {
      const anterior=correspondencias[indice];
      if(anterior&&String(anterior.id)!==String(t.id)&&['EXTRATO','OFX','CSV','XLSX'].includes(String(t.fonte||'').toUpperCase())){duplicatasIgnoradas++;continue;}
      if (['EXTRATO','OFX'].includes(t.fonte)&&t.fitid) {
        const idx = resultado.findIndex(x => DREFluxo.identidade(x) === DREFluxo.identidade(t));
        if (idx >= 0) {
          // Já existe — atualiza categoria/ignorar se o novo tiver classificação
          if (t.categoria && !resultado[idx].categoria) {
            resultado[idx] = { ...resultado[idx], categoria: t.categoria, grupoKey: t.grupoKey, ignorar: t.ignorar };
            atualizados++;
          } else if (t.categoria && resultado[idx].categoria !== t.categoria) {
            // Usuário mudou a classificação — novo tem prioridade
            resultado[idx] = { ...resultado[idx], categoria: t.categoria, grupoKey: t.grupoKey };
            atualizados++;
          } else {
            duplicatasIgnoradas++;
          }
        } else {
          resultado.push(t);
          porFitid[t.fitid] = t;
          novosAdicionados++;
        }
      } else {
        const h = hashSemFitid(t);
        const idx = resultado.findIndex(x => !x.fitid && hashSemFitid(x) === h);
        if (idx >= 0) {
          if (t.categoria && resultado[idx].categoria !== t.categoria) {
            resultado[idx] = { ...resultado[idx], categoria: t.categoria, grupoKey: t.grupoKey };
            atualizados++;
          } else {
            duplicatasIgnoradas++;
          }
        } else {
          resultado.push(t);
          porHash[h] = t;
          novosAdicionados++;
        }
      }
    }

    console.log(`[dre/merge] ${existentes.length} exist + ${novos.length} novos → ${resultado.length} total (${novosAdicionados} add, ${atualizados} atualiz, ${duplicatasIgnoradas} dup)`);
    return resultado;
  }

  // ── POST /salvar ───────────────────────────────────────────────────────────
  r.post('/salvar', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    const { sessao_id, mes_ref, descricao, dados_json, resultado } = req.body;
    if (!mes_ref) return res.status(400).json({ ok: false, erro: 'mes_ref obrigatório' });
    try {
      if (await bloquearSeFechado(mes_ref, req.user?.lojaId)) {
        return res.status(423).json({ ok:false, erro:'Este mês está fechado. Reabra o mês antes de alterar o DRE.', codigo:'DRE_MES_FECHADO' });
      }
      const uid  = req.user?.id || null;
      const lojaId = Number(req.user?.lojaId);
      const desc = descricao || `Sessão ${mes_ref}`;
      const dadosStr = JSON.stringify(dados_json);

      if (!dados_json || !Array.isArray(dados_json.transactions)) {
        return res.status(400).json({ ok:false, erro:'Sessão DRE sem lista de lançamentos válida' });
      }
      const numeroSeguro = v => v == null ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
      const res_receitas   = numeroSeguro(resultado?.receitas);
      const res_despesas   = numeroSeguro(resultado?.despesas);
      const res_cmv        = numeroSeguro(resultado?.cmv);
      const res_lucro_bruto= numeroSeguro(resultado?.lucroBruto);
      const res_lucro_op   = numeroSeguro(resultado?.lucroOp);
      const res_final      = numeroSeguro(resultado?.final);
      if (resultado && [res_receitas,res_despesas,res_cmv,res_lucro_bruto,res_lucro_op,res_final].some(v => v === null)) {
        return res.status(400).json({ ok:false, erro:'Totais do DRE inválidos; recalcule antes de salvar' });
      }

      // Colunas de resultado (só atualiza se enviado)
      const resUpdate = resultado ? `,
        res_receitas    = COALESCE($RES1, res_receitas),
        res_despesas    = COALESCE($RES2, res_despesas),
        res_cmv         = COALESCE($RES3, res_cmv),
        res_lucro_bruto = COALESCE($RES4, res_lucro_bruto),
        res_lucro_op    = COALESCE($RES5, res_lucro_op),
        res_final       = COALESCE($RES6, res_final)` : '';

      function buildParams(base, extraParams=[]) {
        return [...base, ...(resultado ? [res_receitas, res_despesas, res_cmv, res_lucro_bruto, res_lucro_op, res_final] : []), ...extraParams];
      }

      let sid = null;

      // 1) Tenta atualizar pelo sessao_id
      if (sessao_id) {
        const sql = `UPDATE dre_sessoes SET descricao=$1, dados_json=($2::jsonb || jsonb_build_object('estoquesMes',COALESCE($2::jsonb->'estoquesMes',dre_sessoes.dados_json->'estoquesMes','{}'::jsonb))), atualizado_em=NOW()
          ${resultado ? `,res_receitas=$4,res_despesas=$5,res_cmv=$6,res_lucro_bruto=$7,res_lucro_op=$8,res_final=$9` : ''}
          ${resultado ? 'WHERE id=$3 AND loja_id=$10 AND mes_ref=$11 RETURNING id' : 'WHERE id=$3 AND loja_id=$4 AND mes_ref=$5 RETURNING id'}`;
        const params = resultado
          ? [desc, dadosStr, sessao_id, res_receitas, res_despesas, res_cmv, res_lucro_bruto, res_lucro_op, res_final, lojaId, mes_ref]
          : [desc, dadosStr, sessao_id, lojaId, mes_ref];
        const upd = await pool.query(sql, params);
        if (upd.rows.length) {
          sid = upd.rows[0].id;
          console.log(`[dre/salvar] UPDATE by id: mes=${mes_ref} sid=${sid} txs=${(dados_json?.transactions||[]).length} resultado=${JSON.stringify(resultado)}`);
        } else {
          return res.status(409).json({ok:false,codigo:'DRE_SESSAO_INCOMPATIVEL',erro:'Sessão DRE não pertence à loja e ao mês ativos. Recarregue a tela.'});
        }
      }

      // 2) Busca por mes_ref e atualiza
      if (!sid) {
        const existing = await pool.query(
          `SELECT id FROM dre_sessoes WHERE mes_ref=$1 AND loja_id=$2 ORDER BY atualizado_em DESC LIMIT 1`,
          [mes_ref, lojaId]
        );
        if (existing.rows.length) {
          const sql = resultado
            ? `UPDATE dre_sessoes SET descricao=$1,dados_json=($2::jsonb || jsonb_build_object('estoquesMes',COALESCE($2::jsonb->'estoquesMes',dre_sessoes.dados_json->'estoquesMes','{}'::jsonb))),usuario_id=COALESCE($3,usuario_id),atualizado_em=NOW(),
               res_receitas=$5,res_despesas=$6,res_cmv=$7,res_lucro_bruto=$8,res_lucro_op=$9,res_final=$10 WHERE id=$4 AND loja_id=$11`
            : `UPDATE dre_sessoes SET descricao=$1,dados_json=($2::jsonb || jsonb_build_object('estoquesMes',COALESCE($2::jsonb->'estoquesMes',dre_sessoes.dados_json->'estoquesMes','{}'::jsonb))),usuario_id=COALESCE($3,usuario_id),atualizado_em=NOW() WHERE id=$4 AND loja_id=$5`;
          const params = resultado
            ? [desc, dadosStr, uid, existing.rows[0].id, res_receitas, res_despesas, res_cmv, res_lucro_bruto, res_lucro_op, res_final, lojaId]
            : [desc, dadosStr, uid, existing.rows[0].id, lojaId];
          await pool.query(sql, params);
          sid = existing.rows[0].id;
        } else {
          // 3) Cria nova sessão
          const sql = resultado
            ? `INSERT INTO dre_sessoes (mes_ref,descricao,dados_json,usuario_id,res_receitas,res_despesas,res_cmv,res_lucro_bruto,res_lucro_op,res_final,loja_id)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`
            : `INSERT INTO dre_sessoes (mes_ref,descricao,dados_json,usuario_id,loja_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`;
          const params = resultado
            ? [mes_ref, desc, dadosStr, uid, res_receitas, res_despesas, res_cmv, res_lucro_bruto, res_lucro_op, res_final, lojaId]
            : [mes_ref, desc, dadosStr, uid, lojaId];
          const ins = await pool.query(sql, params);
          sid = ins.rows[0]?.id;
        }
      }

      res.json({ ok: true, sessao_id: sid });
    } catch (e) {
      console.error('[dre/salvar]', mes_ref, e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── POST /recuperar/:mes — reconstrói sessão a partir da tabela dre_lancamentos
  r.post('/recuperar/:mes', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    try {
      const mes = decodeURIComponent(req.params.mes);
      const lojaId=req.user.lojaId;
      if (await bloquearSeFechado(mes, req.user?.lojaId)) {
        return res.status(423).json({ok:false,erro:'Este mês está fechado. Reabra antes de recuperar/alterar a sessão.',codigo:'DRE_MES_FECHADO'});
      }
      // Busca sessão ou cria nova
      let sessao = await pool.query(
        `SELECT id, dados_json FROM dre_sessoes WHERE mes_ref=$1 AND loja_id=$2 ORDER BY atualizado_em DESC LIMIT 1`, [mes,lojaId]
      );
      let sessaoId;
      if (!sessao.rows.length) {
        const ins = await pool.query(
          `INSERT INTO dre_sessoes (mes_ref, descricao,loja_id) VALUES ($1,$2,$3) RETURNING id`,
          [mes, `Sessão ${mes} — recuperada da tabela`,lojaId]
        );
        sessaoId = ins.rows[0].id;
      } else {
        sessaoId = sessao.rows[0].id;
      }
      // Busca todos os lançamentos salvos na tabela
      const { rows } = await pool.query(
        `SELECT * FROM dre_lancamentos WHERE sessao_id=$1 AND loja_id=$2 ORDER BY data_lanc ASC, id ASC`,
        [sessaoId,lojaId]
      );
      if (!rows.length) {
        // Tenta por mês sem sessão específica
        const { rows: r2 } = await pool.query(
          `SELECT dl.* FROM dre_lancamentos dl
           JOIN dre_sessoes ds ON ds.id=dl.sessao_id AND ds.loja_id=dl.loja_id
           WHERE dl.mes=$1 AND dl.loja_id=$2 ORDER BY dl.data_lanc ASC, dl.id ASC`, [mes,lojaId]
        );
        if (!r2.length) return res.json({ ok: false, erro: 'Nenhum lançamento encontrado na tabela para este mês' });
        rows.push(...r2);
      }
      // Reconstrói o formato que o frontend espera
      const transactions = rows.map(r => ({
        id: r.id,
        fitid: r.fitid||null,
        lancamento: r.lancamento,
        razaoSocial: r.razao_social||'',
        valor: parseFloat(r.valor||0),
        data: r.data_lanc||'',
        mes: r.mes||mes,
        mesCaixa: r.mes_caixa||r.mes||mes,
        fonte: r.fonte||'EXTRATO',
        categoria: r.categoria||'',
        grupoKey: r.grupo_dre||'',
        ignorar: r.ignorar||false,
        portador: r.portador||'',
      }));
      // Reconstrói e salva o dados_json
      const dadosJson = { ...(sessao.rows[0]?.dados_json||{}), transactions, _recoveredAt: new Date().toISOString() };
      await pool.query(
        `UPDATE dre_sessoes SET dados_json=$1, descricao=$2, atualizado_em=NOW() WHERE id=$3 AND loja_id=$4`,
        [JSON.stringify(dadosJson), `Sessão ${mes} — ${transactions.length} lançamentos (recuperado)`, sessaoId,lojaId]
      );
      res.json({ ok: true, sessao_id: sessaoId, total: transactions.length, transactions });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── GET /lancamentos/:mes — lançamentos salvos na tabela (backup seguro) ────
  r.get('/lancamentos/:mes', async (req, res) => {
    try {
      const mes = decodeURIComponent(req.params.mes); // ex: "03/2026"
      const { rows } = await pool.query(`
        SELECT dl.*, ds.mes_ref, ds.descricao AS sessao_desc
        FROM dre_lancamentos dl
        JOIN dre_sessoes ds ON ds.id = dl.sessao_id AND ds.loja_id=dl.loja_id
        WHERE dl.mes = $1 AND dl.loja_id=$2
        ORDER BY dl.data_lanc ASC, dl.id ASC
      `, [mes,req.user.lojaId]);
      res.json({ ok: true, data: rows, total: rows.length });
    } catch(e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // ── POST /salvar-beacon — chamado pelo sendBeacon ao fechar a aba ──────────
  // sendBeacon não envia headers de autenticação facilmente, usamos body
  r.post('/salvar-beacon', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    try {
      const { sessao_id, mes_ref, dados_json } = req.body;
      if (!mes_ref || !dados_json) return res.sendStatus(204);
      const lojaId=Number(req.user.lojaId);
      if(await bloquearSeFechado(mes_ref,lojaId))return res.status(423).json({ok:false,erro:'Mês fechado',codigo:'DRE_MES_FECHADO'});
      const descricao = `Sessão ${mes_ref} — auto-save ao fechar`;
      if (sessao_id) {
        const cur = await pool.query(`SELECT dados_json,mes_ref FROM dre_sessoes WHERE id=$1 AND loja_id=$2`, [sessao_id,lojaId]);
        if(!cur.rows.length)return res.status(404).json({ok:false,erro:'Sessão não encontrada'});
        if(await bloquearSeFechado(cur.rows[0].mes_ref,lojaId))return res.status(423).json({ok:false,erro:'Mês fechado',codigo:'DRE_MES_FECHADO'});
        if(cur.rows[0].mes_ref!==mes_ref)return res.status(409).json({ok:false,erro:'Mês da sessão incompatível'});
        const txsB = extrairTransacoes(cur.rows[0]?.dados_json);
        const txsNovosB = extrairTransacoes(dados_json);
        const merge = txsNovosB.length > 0 ? mergeTransacoes(txsB, txsNovosB) : (txsB.length > 0 ? txsB : txsNovosB);
        await pool.query(
          `UPDATE dre_sessoes SET dados_json=$1, atualizado_em=NOW() WHERE id=$2 AND loja_id=$3`,
          [JSON.stringify({...dados_json, transactions: merge}), sessao_id,lojaId]
        );
        espelharLancamentos(sessao_id, merge).catch(()=>{});
      } else {
        const existing = await pool.query(
          `SELECT id FROM dre_sessoes WHERE mes_ref=$1 AND loja_id=$2 ORDER BY atualizado_em DESC LIMIT 1`, [mes_ref,lojaId]
        );
        if (existing.rows.length) {
          await pool.query(
            `UPDATE dre_sessoes SET dados_json=$1, atualizado_em=NOW() WHERE id=$2 AND loja_id=$3`,
            [JSON.stringify(dados_json), existing.rows[0].id,lojaId]
          );
          espelharLancamentos(existing.rows[0].id, dados_json?.transactions||[]).catch(()=>{});
        }
      }
      res.sendStatus(204);
    } catch(e) { console.error('[dre/beacon]', e.message); res.sendStatus(204); }
  });

  // ── DELETE /sessoes/:id ────────────────────────────────────────────────────
  r.delete('/sessoes/:id', autoPublish('dre', 'dre_atualizado'), async (req, res) => {
    try {
      const lojaId=Number(req.user.lojaId),id=Number(req.params.id);
      if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({ok:false,erro:'Sessão inválida'});
      const {rows}=await pool.query(`SELECT mes_ref FROM dre_sessoes WHERE id=$1 AND loja_id=$2`,[id,lojaId]);
      if(!rows.length)return res.status(404).json({ok:false,erro:'Sessão não encontrada'});
      if(await bloquearSeFechado(rows[0].mes_ref,lojaId))return res.status(423).json({ok:false,erro:'Mês fechado',codigo:'DRE_MES_FECHADO'});
      await pool.query(`DELETE FROM dre_sessoes WHERE id=$1 AND loja_id=$2`, [id,lojaId]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  // Leitura sem gravação: reutiliza o parser por coordenadas do agente financeiro.
  r.post('/cartao-pdf/preview', upload.single('arquivo'), async(req,res)=>{
    if(!req.file)return res.status(400).json({ok:false,erro:'Arquivo não enviado'});
    if(!/\.pdf$/i.test(req.file.originalname||''))return res.status(400).json({ok:false,erro:'Envie uma fatura PDF'});
    try{
      const preview=await interpretarCaixaPdfV3(req.file.buffer,String(req.body?.senha||''),req.file.originalname);
      res.json(preview.ok?{ok:true,preview}:{ok:false,codigo:preview.codigo,erro:preview.erro});
    }catch(e){console.error('[dre/cartao-pdf]',e.name);res.status(422).json({ok:false,erro:'Não foi possível ler a fatura PDF. Verifique o arquivo e a senha, se houver.'});}
  });

  // ── POST /import-extrato ───────────────────────────────────────────────────
  r.post('/import-extrato', autoPublish('dre', 'dre_atualizado'), upload.single('arquivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ ok: false, erro: 'Arquivo não enviado' });

    try {
      const ext  = (req.file.originalname || '').split('.').pop().toLowerCase();
      let lancamentos = [];

      if (ext === 'ofx' || ext === 'ofc') {
        // Parse OFX (texto estruturado)
        const rawLancs = parseOFX(req.file.buffer.toString('utf8'));
      // Enriquece com nome do fornecedor via CNPJ da tabela de lookup
      lancamentos = await Promise.all(rawLancs.map(async l => {
        if (l.cnpjDoc) {
          try {
            const { rows } = await pool.query(
              `SELECT nome FROM fornecedores_lookup WHERE cnpj_num=$1 LIMIT 1`, [l.cnpjDoc]
            );
            if (rows.length) l.razaoSocial = rows[0].nome;
          } catch(_) {}
        }
        return l;
      }));
      } else if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') {
        // Parse XLSX / CSV
        lancamentos = parseXLSXExtrato(req.file.buffer, ext);
      } else {
        return res.status(422).json({ ok: false, erro: 'Formato não suportado. Use XLSX, CSV ou OFX.' });
      }

      if (!lancamentos.length) {
        return res.status(422).json({ ok: false, erro: 'Nenhum lançamento encontrado no arquivo.' });
      }
      // Identidade estável inclusive em CSV/XLSX sem FITID. Duas linhas iguais
      // no mesmo arquivo continuam distintas pelo índice; reenvio não as duplica.
      const extratoArquivoHash=createHash('sha256').update(req.file.buffer).digest('hex');
      lancamentos.forEach((l,i)=>{l.extratoArquivoHash=extratoArquivoHash;l.extratoLinha=i;});

      // ── Auto-baixa de boletos: se lançamento do extrato bate com boleto pelo valor ──
      let boletosQuitados = 0;
      const lancamentosComBoleto = [];
      for (const l of lancamentos) {
        if (!l.valor || parseFloat(l.valor) >= 0) continue; // só débitos
        const valorCentavos = Math.round(Math.abs(parseFloat(l.valor)) * 100);
        if (!valorCentavos) continue;

        try {
          // Busca boletos em aberto com valor próximo (±1 centavo)
          // A data de vencimento deve ser próxima da data do pagamento (±45 dias)
          // Isso evita vincular parcelas futuras quando há múltiplos boletos do mesmo valor
          const dtPagamento = l.data || new Date().toISOString().slice(0,10);
          const { rows: boletos } = await pool.query(`
            SELECT id, valor, vencimento, fornecedor
            FROM boletos
            WHERE status IN ('avencer','vencido')
              AND ABS(ROUND(valor::numeric * 100) - $1) <= 1
              AND (
                vencimento IS NULL
                OR ABS(vencimento - $2::date) <= 4
              )
            ORDER BY ABS(vencimento - $2::date) ASC, ABS(ROUND(valor::numeric * 100) - $1) ASC
            LIMIT 3
          `, [valorCentavos, dtPagamento]);

          // Só efetua baixa automática quando há um único candidato. Dois boletos
          // iguais exigem escolha manual para não pagar a parcela errada.
          if (boletos.length === 1) {
            const boleto = boletos[0];
            const dtPag = dtPagamento;
            const descExtrato = [l.lancamento, l.memo, l.razaoSocial]
              .filter(Boolean).filter(s => s !== 'BOLETO')
              .join(' — ') || l.lancamento || 'Extrato vinculado';
            await pool.query(`
              UPDATE boletos SET
                status = 'pago',
                dt_pagamento = $1::date,
                mes_caixa = TO_CHAR($1::date, 'MM/YYYY'),
                vinculado_extrato = true,
                extrato_lancamento = $2,
                atualizado_em = NOW()
              WHERE id = $3
            `, [dtPag, descExtrato, boleto.id]);
            boletosQuitados++;
            lancamentosComBoleto.push({ lancamento: l, boletoId: boleto.id });
            // Marca o lançamento com o boletoId para deduplicação no frontend
            l.boletoId = boleto.id;
            // Não define categoria aqui — será classificado normalmente pelo DRE
          } else if (boletos.length > 1) {
            l.boletoAmbiguo = true;
            l.boletosCandidatos = boletos.map(b => ({ id:b.id, fornecedor:b.fornecedor, vencimento:b.vencimento }));
          }
        } catch(e) {
          console.warn('[dre/import-extrato] auto-baixa boleto:', e.message);
        }
      }

      // Verifica sessão existente do mês para informar sobre possíveis duplicatas
      const mesImport = lancamentos[0]?.mes || '';
      let duplicatasEstimadas = 0;
      if (mesImport) {
        const sessaoExist = await pool.query(
          `SELECT dados_json FROM dre_sessoes WHERE mes_ref=$1 AND loja_id=$2 ORDER BY atualizado_em DESC LIMIT 1`,
          [mesImport,Number(req.user.lojaId)]
        ).catch(()=>({ rows: [] }));
        if (sessaoExist.rows.length) {
          const txExist = extrairTransacoes(sessaoExist.rows[0].dados_json);
          const antes=DREFluxo.deduplicar(txExist).fontes;
          duplicatasEstimadas=DREFluxo.compararImportacao(antes,lancamentos).filter(Boolean).length;
        }
      }
      res.json({ ok: true, lancamentos, total: lancamentos.length, duplicatasEstimadas, boletosQuitados });
    } catch (e) {
      console.error('[dre/import-extrato]', e.message);
      res.status(500).json({ ok: false, erro: 'Erro ao processar arquivo: ' + e.message });
    }
  });

  // ── Fechamento mensal seguro ───────────────────────────────────────────────
  r.get('/fechamento', async (req,res)=>{
    try{
      const mes=String(req.query.mes||'').trim();
      if(!/^\d{2}\/\d{4}$/.test(mes)) return res.status(400).json({ok:false,erro:'mes inválido'});
      const lojaId=Number(req.user?.lojaId);
      const [f,check,eventos]=await Promise.all([
        estadoFechamento(mes,lojaId),
        checklistFechamento(mes,lojaId),
        pool.query(`SELECT evento,usuario_nome,justificativa,criado_em FROM dre_fechamento_eventos WHERE loja_id=$1 AND mes_ref=$2 ORDER BY criado_em DESC LIMIT 30`,[lojaId,mes]),
      ]);
      res.json({ok:true,data:{
        mes,status:f?.status||'ABERTO',fechado_em:f?.fechado_em||null,fechado_por_nome:f?.fechado_por_nome||null,
        reaberto_em:f?.reaberto_em||null,reaberto_por_nome:f?.reaberto_por_nome||null,motivo_reabertura:f?.motivo_reabertura||null,
        checklist:{itens:check.itens,pronto:check.pronto},historico:eventos.rows
      }});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/fechamento/fechar', autoPublish('dre','dre_fechado'), async (req,res)=>{
    const perfil=String(req.user?.perfil||'').toLowerCase();
    if(!['admin','financeiro'].includes(perfil)) return res.status(403).json({ok:false,erro:'Sem permissão para fechar o DRE'});
    try{
      const mes=String(req.body?.mes_ref||'').trim();
      if(!/^\d{2}\/\d{4}$/.test(mes)) return res.status(400).json({ok:false,erro:'mes_ref inválido'});
      const lojaId=Number(req.user?.lojaId);
      const atual=await estadoFechamento(mes,lojaId);
      if(atual?.status==='FECHADO') return res.json({ok:true,data:atual,ja_fechado:true});
      const check=await checklistFechamento(mes,lojaId);
      if(!check.sessao) return res.status(409).json({ok:false,erro:'Não existe sessão salva para este mês'});
      const bloqueios=check.itens.filter(i=>i.urgente&&!i.ok);
      if(bloqueios.length) return res.status(409).json({ok:false,erro:'Existem pendências obrigatórias antes do fechamento',pendencias:bloqueios});
      const snapshot={
        mes_ref:mes,
        sessao_id:check.sessao.id,
        dados_json:check.sessao.dados_json,
        resultado:{
          receitas:Number(check.sessao.res_receitas||0),despesas:Number(check.sessao.res_despesas||0),
          cmv:Number(check.sessao.res_cmv||0),lucroBruto:Number(check.sessao.res_lucro_bruto||0),
          lucroOp:Number(check.sessao.res_lucro_op||0),final:Number(check.sessao.res_final||0)
        },
        total_lancamentos:check.txs.length,
        criado_em:new Date().toISOString()
      };
      const nome=nomeUsuario(req);
      const {rows}=await pool.query(`
        INSERT INTO dre_fechamentos(loja_id,mes_ref,status,sessao_id,snapshot_json,checklist_json,fechado_por,fechado_por_nome,fechado_em,atualizado_em)
        VALUES($7,$1,'FECHADO',$2,$3::jsonb,$4::jsonb,$5,$6,NOW(),NOW())
        ON CONFLICT(loja_id,mes_ref) DO UPDATE SET status='FECHADO',sessao_id=EXCLUDED.sessao_id,
          snapshot_json=EXCLUDED.snapshot_json,checklist_json=EXCLUDED.checklist_json,fechado_por=EXCLUDED.fechado_por,
          fechado_por_nome=EXCLUDED.fechado_por_nome,fechado_em=NOW(),reaberto_por=NULL,reaberto_por_nome=NULL,reaberto_em=NULL,
          motivo_reabertura=NULL,atualizado_em=NOW()
        RETURNING *`,[mes,check.sessao.id,JSON.stringify(snapshot),JSON.stringify({itens:check.itens,pronto:check.pronto}),req.user?.id||null,nome,lojaId]);
      await pool.query(`INSERT INTO dre_fechamento_eventos(loja_id,mes_ref,evento,usuario_id,usuario_nome) VALUES($4,$1,'FECHADO',$2,$3)`,[mes,req.user?.id||null,nome,lojaId]);
      res.json({ok:true,data:rows[0],snapshot});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  r.post('/fechamento/reabrir', autoPublish('dre','dre_reaberto'), async (req,res)=>{
    if(String(req.user?.perfil||'').toLowerCase()!=='admin') return res.status(403).json({ok:false,erro:'Apenas administrador pode reabrir um mês fechado'});
    try{
      const mes=String(req.body?.mes_ref||'').trim();
      if(!/^\d{2}\/\d{4}$/.test(mes)) return res.status(400).json({ok:false,erro:'mes_ref inválido'});
      const motivo=String(req.body?.motivo||'').trim();
      if(motivo.length<5) return res.status(400).json({ok:false,erro:'Informe o motivo da reabertura'});
      const nome=nomeUsuario(req);
      const lojaId=Number(req.user?.lojaId);
      const {rows}=await pool.query(`
        UPDATE dre_fechamentos SET status='ABERTO',reaberto_por=$3,reaberto_por_nome=$4,reaberto_em=NOW(),
          motivo_reabertura=$5,atualizado_em=NOW() WHERE loja_id=$1 AND mes_ref=$2 RETURNING *`,[lojaId,mes,req.user?.id||null,nome,motivo]);
      if(!rows.length) return res.status(404).json({ok:false,erro:'Fechamento não encontrado'});
      await pool.query(`INSERT INTO dre_fechamento_eventos(loja_id,mes_ref,evento,usuario_id,usuario_nome,justificativa) VALUES($5,$1,'REABERTO',$2,$3,$4)`,[mes,req.user?.id||null,nome,motivo,lojaId]);
      res.json({ok:true,data:rows[0]});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── GET /relatorio/:mes ────────────────────────────────────────────────────
  // ── GET /checklist/:mes — fechamento guiado (fonte: sessão atual) ──────────
  r.get('/checklist/:mes(*)', async (req,res)=>{
    try{
      const mes=decodeURIComponent(req.params.mes);
      const check=await checklistFechamento(mes,req.user?.lojaId);
      res.json({ok:true,data:{mes,itens:check.itens,pronto:check.pronto}});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── GET /auditoria-franquia/:mes — auditoria somente leitura antes de exportar ──
  r.get('/auditoria-franquia/:mes(*)', async (req,res)=>{
    try{
      const mes=decodeURIComponent(req.params.mes);
      if(!/^\d{2}\/\d{4}$/.test(mes)) return res.status(400).json({ok:false,erro:'Mês inválido'});
      const lojaId=Number(req.user?.lojaId);
      const check=await checklistFechamento(mes,lojaId);

      const {rows:sessoes}=await pool.query(`
        SELECT id,usuario_id,atualizado_em,res_receitas,res_despesas,res_cmv,res_lucro_bruto,res_lucro_op,res_final,dados_json
        FROM dre_sessoes
        WHERE loja_id=$1 AND mes_ref=$2
        ORDER BY atualizado_em DESC,id DESC
      `,[lojaId,mes]);
      const sessao=sessoes[0]||null;
      const txs=sessao?extrairTransacoes(sessao.dados_json):[];
      const ativosMes=txs.filter(t=>!t?.ignorar && String(t?.mes||mes)===mes);
      const analise=analiseTransacoesSessao(ativosMes);

      const [fatQ,ccPendQ,ccDupQ,royQ]=await Promise.all([
        pool.query(`SELECT COUNT(*)::int AS n,COALESCE(SUM(fat_bruto),0)::numeric AS total
          FROM faturamento_periodos WHERE loja_id=$1 AND TO_CHAR(data_inicio,'MM/YYYY')=$2`,[lojaId,mes]),
        pool.query(`SELECT COUNT(*)::int AS n,COALESCE(SUM(ABS(cfi.valor)),0)::numeric AS total
          FROM cartao_fatura_itens cfi
          JOIN cartao_faturas cf ON cf.id=cfi.fatura_id
          WHERE cf.loja_id=$1 AND cfi.loja_id=$1 AND cf.competencia=$2
            AND COALESCE(cfi.removido,false)=false
            AND COALESCE(TRIM(cfi.categoria_dre),'')=''`,[lojaId,mes]).catch(()=>({rows:[{n:0,total:0}]})),
        pool.query(`SELECT COUNT(*)::int AS n,COALESCE(SUM(ABS(valor_total)),0)::numeric AS total
          FROM cartao_faturas
          WHERE loja_id=$1 AND competencia=$2
            AND (COALESCE(possivel_duplicidade,false)=true OR UPPER(COALESCE(situacao,'')) IN ('DUPLICADA','DUPLICIDADE'))`,[lojaId,mes]).catch(()=>({rows:[{n:0,total:0}]})),
        pool.query(`SELECT valor FROM config_sistema WHERE loja_id=$1 AND chave='taxa_royalties_pct' LIMIT 1`,[lojaId]).catch(()=>({rows:[]}))
      ]);

      const faturamento=Number(fatQ.rows[0]?.total||0);
      const receitas=Number(sessao?.res_receitas||0);
      const diffFat=Math.abs(receitas-faturamento);
      const semCatMes=ativosMes.filter(t=>!String(t?.categoria||'').trim());
      const ownCnpj=ativosMes.filter(t=>String(t?.cnpjDoc||t?.cnpj||'').replace(/\D/g,'')==='46237080000102'
        && !['Transferência entre contas'].includes(String(t?.categoria||'')));
      const mesInvalido=txs.filter(t=>!t?.ignorar && !/^\d{2}\/\d{4}$/.test(String(t?.mes||'')));
      const neutras=new Set(['Transferência entre contas','Pagamento de Cartão','Pagamento de Fatura CC']);
      const neutrasAtivas=ativosMes.filter(t=>neutras.has(String(t?.categoria||'')));

      const [mm,yy]=mes.split('/').map(Number);
      const prevDate=new Date(yy,mm-2,1);
      const mesAnt=String(prevDate.getMonth()+1).padStart(2,'0')+'/'+prevDate.getFullYear();
      const estoques=(sessao?.dados_json && typeof sessao.dados_json==='object' ? sessao.dados_json.estoquesMes : null)||{};
      const temEstoqueAnt=Number.isFinite(Number(estoques[mesAnt]));
      const temEstoqueAtual=Number.isFinite(Number(estoques[mes]));

      const bloqueios=[];
      const avisos=[];
      const ok=(id,label,detalhe)=>({id,nivel:'ok',label,detalhe});
      const fail=(id,label,detalhe)=>{bloqueios.push({id,nivel:'bloqueio',label,detalhe});};
      const warn=(id,label,detalhe)=>{avisos.push({id,nivel:'aviso',label,detalhe});};

      const pendenciasFluxo=await pendenciasFluxoMes(txs,lojaId,mes);
      if(pendenciasFluxo.length) fail('fluxo_cartao','Valores ainda a classificar ou detalhar',pendenciasFluxo.length+' pendência(s). O DRE é provisório até a conciliação.');
      if(!sessao) fail('sessao','Sessão oficial do DRE','Nenhuma sessão salva para '+mes);
      if(sessoes.length>1){
        const assinaturas=new Set(sessoes.map(s=>[
          Number(s.res_receitas||0).toFixed(2),Number(s.res_despesas||0).toFixed(2),Number(s.res_final||0).toFixed(2)
        ].join('|')));
        (assinaturas.size>1?fail:warn)('sessoes_multiplas','Mais de uma sessão no mês',
          sessoes.length+' sessões encontradas; '+(assinaturas.size>1?'os resultados são diferentes':'os totais coincidem'));
      }
      if(sessao && [sessao.res_receitas,sessao.res_despesas,sessao.res_cmv,sessao.res_lucro_bruto,sessao.res_lucro_op,sessao.res_final].some(v=>v==null))
        fail('totais','Totais oficiais não persistidos','Salve/recalcule o DRE antes de exportar');
      if(!fatQ.rows[0]?.n) fail('faturamento','Faturamento não importado','Não existe faturamento para '+mes);
      else if(diffFat>0.01) fail('faturamento_diverge','Receita do DRE diferente do faturamento',
        'DRE R$ '+receitas.toFixed(2)+' × Faturamento R$ '+faturamento.toFixed(2)+' · diferença R$ '+diffFat.toFixed(2));
      if(semCatMes.length) fail('sem_categoria','Lançamentos sem categoria',semCatMes.length+' lançamento(s) · R$ '+semCatMes.reduce((s,t)=>s+Math.abs(Number(t.valor||0)),0).toFixed(2));
      if(analise.duplicidades.length) fail('duplicidades','Possíveis duplicidades no mês',analise.duplicidades.length+' grupo(s) encontrados');
      if(analise.pagFaturaSemVinculo.length) fail('cartao_pagamento','Pagamento de cartão sem vínculo',
        analise.pagFaturaSemVinculo.length+' lançamento(s) · R$ '+analise.valorPagFaturaSemVinculo.toFixed(2));
      const ccPend=Number(ccPendQ.rows[0]?.n||0);
      if(ccPend) fail('cc_sem_categoria','Itens de cartão sem categoria',ccPend+' item(ns) · R$ '+Number(ccPendQ.rows[0]?.total||0).toFixed(2));
      const ccDup=Number(ccDupQ.rows[0]?.n||0);
      if(ccDup) fail('cc_duplicada','Faturas de cartão marcadas como possível duplicidade',ccDup+' fatura(s) · R$ '+Number(ccDupQ.rows[0]?.total||0).toFixed(2));
      if(mesInvalido.length) fail('mes_invalido','Lançamentos com competência inválida',mesInvalido.length+' lançamento(s)');
      if(ownCnpj.length) fail('cnpj_proprio','CNPJ próprio classificado como fornecedor/receita',
        ownCnpj.length+' lançamento(s) precisam ser tratados como transferência própria');
      if(!temEstoqueAnt || !temEstoqueAtual) fail('estoque','Estoque para cálculo do CMV incompleto',
        'Necessário estoque final de '+mesAnt+' e '+mes+' para o DRE por competência');
      if(analise.pagamentosParecidos) warn('pagamentos_parecidos','Pagamentos parecidos',analise.pagamentosParecidos+' par(es) para revisão manual');
      const checklistAvisos=(check.itens||[]).filter(i=>!i.ok && !i.urgente);
      checklistAvisos.forEach(i=>warn('check_'+i.id,i.label,i.valor||'Revisar'));
      if(neutrasAtivas.length) avisos.push({id:'neutras',nivel:'info',label:'Movimentos neutros excluídos do resultado',detalhe:neutrasAtivas.length+' lançamento(s)'});

      const itensOk=[];
      if(sessao) itensOk.push(ok('sessao_ok','Sessão encontrada','#'+sessao.id+' · atualizada '+new Date(sessao.atualizado_em).toLocaleString('pt-BR')));
      if(fatQ.rows[0]?.n && diffFat<=0.01) itensOk.push(ok('fat_ok','Receita confere com faturamento','R$ '+faturamento.toFixed(2)));
      if(!semCatMes.length) itensOk.push(ok('cat_ok','Classificação','Todos os lançamentos do mês classificados'));
      if(!ccPend) itensOk.push(ok('cc_ok','Cartão de crédito','Todos os itens da competência classificados'));
      if(temEstoqueAnt&&temEstoqueAtual) itensOk.push(ok('estoque_ok','Estoques para CMV','Base '+mesAnt+' e '+mes+' disponível'));

      const taxaRoy=royQ.rows[0]?.valor==null?null:Number(royQ.rows[0].valor);
      res.json({ok:true,data:{
        mes,apto:bloqueios.length===0,status:bloqueios.length===0?'APTO_PARA_ENVIO':'NAO_APTO',
        bloqueios,avisos,ok_itens:itensOk,
        resumo:{
          sessao_id:sessao?.id||null,sessoes_mes:sessoes.length,lancamentos_mes:ativosMes.length,
          receitas_oficiais:receitas,despesas_oficiais:Number(sessao?.res_despesas||0),
          cmv_oficial:Number(sessao?.res_cmv||0),resultado_final:Number(sessao?.res_final||0),
          faturamento,diferenca_faturamento:diffFat,taxa_royalties_pct:taxaRoy,
          estoque_anterior:temEstoqueAnt?Number(estoques[mesAnt]):null,
          estoque_atual:temEstoqueAtual?Number(estoques[mes]):null
        }
      }});
    }catch(e){
      console.error('[dre/auditoria-franquia]',e.message);
      res.status(500).json({ok:false,erro:e.message});
    }
  });

  // ── Leituras consolidadas do DRE: usam a mesma sessão/resultados da tela ──
  const CATS_NEUTRAS_RELATORIO = new Set(['Transferência entre contas','Pagamento de Cartão','Pagamento de Fatura CC']);

  async function ultimaSessaoDre(mes, lojaId) {
    const {rows}=await pool.query(`
      SELECT id,mes_ref,dados_json,atualizado_em,
             res_receitas,res_despesas,res_cmv,res_lucro_bruto,res_lucro_op,res_final
      FROM dre_sessoes
      WHERE loja_id=$1 AND mes_ref=$2
      ORDER BY atualizado_em DESC LIMIT 1
    `,[Number(lojaId),mes]);
    return rows[0]||null;
  }

  function detalheDespesasSessao(sessao, mes) {
    const txs=DREFluxo.resolver(extrairTransacoes(sessao?.dados_json),'comp').linhas.filter(t=>{
      if(t?.ignorar) return false;
      if(CATS_NEUTRAS_RELATORIO.has(String(t.categoria))) return false;
      const m=String(t?.mes||mes);
      return m===mes && Number(t?.valor||0)<0;
    });
    const por=new Map();
    for(const t of txs){
      const cat=String(t.categoria||'Sem categoria');
      const nome=String(t.razaoSocial||t.fornecedor||t.portador||t.lancamento||t.descricao||'Sem fornecedor');
      const k=nome+'|'+cat;
      if(!por.has(k)) por.set(k,{nome,categoria:cat,total:0,qtd:0});
      const item=por.get(k); item.total+=Math.abs(Number(t.valor||0)); item.qtd++;
    }
    const porCategoria=new Map();
    for(const t of txs){
      const cat=String(t.categoria||'Sem categoria');
      if(!porCategoria.has(cat)) porCategoria.set(cat,{categoria:cat,total:0,qtd:0});
      const item=porCategoria.get(cat); item.total+=Math.abs(Number(t.valor||0)); item.qtd++;
    }
    return {
      top:[...por.values()].sort((a,b)=>b.total-a.total).slice(0,5),
      categorias:[...porCategoria.values()].sort((a,b)=>b.total-a.total),
    };
  }

  // ── GET /diagnostico/:mes — fonte única = dre_sessoes.res_* ──────────────
  r.get('/diagnostico/:mes(*)', async (req,res)=>{
    try{
      const mes=decodeURIComponent(req.params.mes);
      const [mm,yy]=mes.split('/').map(Number);
      const mesAnt=mm===1?`12/${yy-1}`:`${String(mm-1).padStart(2,'0')}/${yy}`;
      const lojaId=Number(req.user?.lojaId);
      const [atual,anterior]=await Promise.all([ultimaSessaoDre(mes,lojaId),ultimaSessaoDre(mesAnt,lojaId)]);
      if(!atual) return res.status(404).json({ok:false,erro:'Nenhuma sessão DRE encontrada para este mês'});

      const rec=Number(atual.res_receitas||0), desp=Number(atual.res_despesas||0), resultado=Number(atual.res_final||0);
      const recAnt=Number(anterior?.res_receitas||0), despAnt=Number(anterior?.res_despesas||0);
      const margem=rec>0?(resultado/rec*100):0;
      const detalhes=detalheDespesasSessao(atual,mes);
      const pct=(a,b)=>b>0?((a-b)/b*100):null;
      const varDesp=pct(desp,despAnt), varRec=pct(rec,recAnt);
      const brl=v=>'R$ '+Number(v||0).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
      const alertas=[];
      if(varDesp!=null&&varDesp>10) alertas.push({tipo:'alerta',msg:`Despesas aumentaram ${varDesp.toFixed(1)}% vs mês anterior (${brl(despAnt)} → ${brl(desp)})`});
      if(varDesp!=null&&varDesp<-10) alertas.push({tipo:'ok',msg:`Despesas reduziram ${Math.abs(varDesp).toFixed(1)}% vs mês anterior`});
      if(varRec!=null&&varRec>5) alertas.push({tipo:'ok',msg:`Receitas cresceram ${varRec.toFixed(1)}% vs mês anterior`});
      if(varRec!=null&&varRec<-5) alertas.push({tipo:'alerta',msg:`Receitas caíram ${Math.abs(varRec).toFixed(1)}% vs mês anterior`});
      if(resultado<0) alertas.push({tipo:'critico',msg:`Resultado negativo: ${brl(Math.abs(resultado))} de prejuízo (margem ${margem.toFixed(1)}%)`});
      if(detalhes.top.length){
        const top=detalhes.top[0], pctTop=desp>0?(top.total/desp*100):0;
        if(pctTop>20) alertas.push({tipo:'info',msg:`${top.nome} representa ${pctTop.toFixed(0)}% das despesas oficiais do mês (${brl(top.total)})`});
      }
      res.json({ok:true,data:{
        mes,mes_ant:mesAnt,fonte:'dre_sessoes',modo_resultado:'competencia',
        resumo:{receitas:rec,despesas:desp,resultado,margem:Number(margem.toFixed(1)),margem_fmt:margem.toFixed(1)+'%'},
        comparativo:{var_receitas_pct:varRec==null?null:Number(varRec.toFixed(1)),var_despesas_pct:varDesp==null?null:Number(varDesp.toFixed(1))},
        top_despesas:detalhes.top,por_categoria:detalhes.categorias,alertas,
        atualizado_em:atual.atualizado_em
      }});
    }catch(e){console.error('[dre/diagnostico]',e.message);res.status(500).json({ok:false,erro:e.message});}
  });

  // ── GET /evolucao — usa somente os resultados oficiais persistidos ─────────
  r.get('/evolucao', async (req,res)=>{
    try{
      const lojaId=Number(req.user?.lojaId);
      const {rows}=await pool.query(`
        SELECT mes_ref AS mes,
               COALESCE(res_receitas,0)::numeric AS receitas,
               COALESCE(res_despesas,0)::numeric AS despesas,
               COALESCE(res_final,0)::numeric AS resultado,
               atualizado_em
        FROM (
          SELECT mes_ref,res_receitas,res_despesas,res_final,atualizado_em,
                 ROW_NUMBER() OVER(PARTITION BY mes_ref ORDER BY atualizado_em DESC,id DESC) AS rn
          FROM dre_sessoes
          WHERE loja_id=$1 AND mes_ref ~ '^(0[1-9]|1[0-2])/[0-9]{4}$'
        ) s
        WHERE rn=1
        ORDER BY SPLIT_PART(mes_ref,'/',2)::int DESC,SPLIT_PART(mes_ref,'/',1)::int DESC
        LIMIT 12
      `,[lojaId]);
      res.json({ok:true,data:rows,fonte:'dre_sessoes',modo_resultado:'competencia'});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ── GET /relatorio/:mes — sessão/snapshot + totais oficiais ────────────────
  r.get('/relatorio/:mes(*)', async (req,res)=>{
    try{
      const mes=decodeURIComponent(req.params.mes);
      const lojaId=Number(req.user?.lojaId);
      const fechamento=await estadoFechamento(mes,lojaId);
      let dados=null, oficial=null, sessaoId=null, fonte='SESSAO_ATUAL', atualizadoEm=null;

      if(fechamento?.status==='FECHADO' && fechamento.snapshot_json){
        const snap=typeof fechamento.snapshot_json==='string'?JSON.parse(fechamento.snapshot_json):fechamento.snapshot_json;
        dados=snap?.dados_json||null; oficial=snap?.resultado||null; sessaoId=snap?.sessao_id||fechamento.sessao_id;
        fonte='FECHAMENTO'; atualizadoEm=fechamento.fechado_em;
      } else {
        const sessao=await ultimaSessaoDre(mes,lojaId);
        if(sessao){
          dados=sessao.dados_json;sessaoId=sessao.id;atualizadoEm=sessao.atualizado_em;
          oficial={
            receitas:Number(sessao.res_receitas||0),despesas:Number(sessao.res_despesas||0),cmv:Number(sessao.res_cmv||0),
            lucroBruto:Number(sessao.res_lucro_bruto||0),lucroOp:Number(sessao.res_lucro_op||0),final:Number(sessao.res_final||0)
          };
        }
      }
      if(!dados) return res.status(404).json({ok:false,erro:'Nenhuma sessão encontrada para este mês'});
      const fluxo=DREFluxo.resolver(extrairTransacoes(dados),'comp');
      const txs=fluxo.linhas.filter(t=>!CATS_NEUTRAS_RELATORIO.has(String(t?.categoria||'')));
      const estrutura=buildDRE(txs);
      estrutura.totalReceitas=Number(oficial?.receitas||0);
      estrutura.totalDespesas=Number(oficial?.despesas||0);
      estrutura.resultado=Number(oficial?.final||0);
      estrutura.cmv=Number(oficial?.cmv||0);
      estrutura.lucroBruto=Number(oficial?.lucroBruto||0);
      estrutura.lucroOperacional=Number(oficial?.lucroOp||0);
      estrutura.margemBruta=estrutura.totalReceitas>0?((estrutura.resultado/estrutura.totalReceitas)*100).toFixed(2):'0.00';

      res.json({ok:true,mes,fonte,modo_resultado:'competencia',sessao_id:sessaoId,atualizado_em:atualizadoEm,provisorio:fonte!=='FECHAMENTO'&&fluxo.pendencias.length>0,pendencias:fluxo.pendencias,data:estrutura});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // ══════════════════════════════════════════════════════════════════════════
  // CONTROLE DE FATURAS DE CARTÃO — Sprint 6.7-B
  // ══════════════════════════════════════════════════════════════════════════

  // GET /api/dre/cartao-faturas — lista todas as faturas com KPIs
  // ── DELETE /cartao-faturas/:id — remove fatura + lançamentos vinculados no DRE
  r.delete('/cartao-faturas/:id', autenticar(['admin','gestor']), async (req, res) => {
    const faturaId = parseInt(req.params.id);
    try {
      const { rows } = await pool.query(
        `SELECT * FROM cartao_faturas WHERE id=$1`, [faturaId]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Fatura não encontrada' });
      const fatura = rows[0];
      if (fatura.competencia && await bloquearSeFechado(fatura.competencia, req.user?.lojaId)) {
        return res.status(423).json({ok:false,erro:'A competência desta fatura está em um DRE fechado. Reabra o mês antes de excluir a fatura.',codigo:'DRE_MES_FECHADO'});
      }
      const faturaCC = fatura.fatura_id_ref; // ex: "CC_04_2026_ItauNovo"

      let txsRemovidas = 0;
      let sessoesAlteradas = 0;

      if (faturaCC) {
        // Varrer todas as sessões DRE removendo transações desta fatura
        const { rows: sessoes } = await pool.query(
          `SELECT id, mes_ref, dados_json FROM dre_sessoes`
        );
        for (const s of sessoes) {
          if (await bloquearSeFechado(s.mes_ref, req.user?.lojaId)) {
            const txsFechados = s.dados_json?.transactions || [];
            if (txsFechados.some(t => t.faturaCC === faturaCC)) {
              return res.status(423).json({ok:false,erro:'Esta fatura possui lançamentos em mês fechado ('+s.mes_ref+'). Reabra o mês antes de excluir.',codigo:'DRE_MES_FECHADO'});
            }
            continue;
          }
          const txs = s.dados_json?.transactions || [];
          const filtradas = txs.filter(t => t.faturaCC !== faturaCC);
          if (filtradas.length !== txs.length) {
            txsRemovidas += (txs.length - filtradas.length);
            sessoesAlteradas++;
            await pool.query(
              `UPDATE dre_sessoes SET dados_json = $1, atualizado_em = NOW() WHERE id = $2`,
              [JSON.stringify({ ...s.dados_json, transactions: filtradas }), s.id]
            );
          }
        }
      }

      // Deleta a fatura (cartao_fatura_itens cai em cascata via FK)
      await pool.query(`DELETE FROM cartao_faturas WHERE id=$1`, [faturaId]);

      res.json({
        ok: true,
        msg: `Fatura excluída. ${txsRemovidas} lançamento(s) removido(s) em ${sessoesAlteradas} sessão(ões).`,
        txsRemovidas, sessoesAlteradas,
      });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── Agrupamento manual de cartão (cartões adicionais/corporativos) ────────
  r.get('/cartao-apelidos', autenticar(), async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT chave, grupo_id, grupo_label FROM cartao_apelido_mapa`);
      const mapa = {};
      rows.forEach(r => { mapa[r.chave] = { grupo_id: r.grupo_id, grupo_label: r.grupo_label }; });
      res.json({ ok: true, data: mapa });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  r.post('/cartao-apelidos', autenticar(), async (req, res) => {
    try {
      const { chave, grupo_id, grupo_label } = req.body || {};
      if (!chave || !grupo_id) return res.status(400).json({ ok: false, erro: 'chave e grupo_id são obrigatórios' });
      await pool.query(`
        INSERT INTO cartao_apelido_mapa (chave, grupo_id, grupo_label, atualizado_em)
        VALUES ($1,$2,$3,NOW())
        ON CONFLICT (loja_id, chave) DO UPDATE SET grupo_id=$2, grupo_label=$3, atualizado_em=NOW()
      `, [chave, grupo_id, grupo_label || null]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  r.delete('/cartao-apelidos/:chave', autenticar(), async (req, res) => {
    try {
      await pool.query(`DELETE FROM cartao_apelido_mapa WHERE chave=$1`, [req.params.chave]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ ok: false, erro: e.message }); }
  });

  r.get('/cartao-faturas', autenticar(), async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          cf.id, cf.cartao, cf.bandeira, cf.competencia,
          TO_CHAR(cf.vencimento, 'YYYY-MM-DD')             AS vencimento,
          cf.valor_total, cf.qtd_itens, cf.status, cf.arquivo_nome, cf.fatura_id_ref,
          cf.possivel_duplicidade, cf.situacao, cf.importado_em,
          TO_CHAR(cf.importado_em, 'YYYY-MM-DD HH24:MI')   AS importado_fmt,
          TO_CHAR(cf.data_pagamento, 'YYYY-MM-DD')          AS data_pagamento,
          -- Contagem de itens classificados (para status automático)
          (SELECT COUNT(*) FROM cartao_fatura_itens
           WHERE fatura_id = cf.id AND loja_id=$1 AND COALESCE(removido,false)=false
             AND COALESCE(TRIM(categoria_dre),'')<>'') AS itens_classificados,
          (SELECT COUNT(*) FROM cartao_fatura_itens
           WHERE fatura_id = cf.id AND loja_id=$1 AND COALESCE(removido,false)=false) AS itens_total
        FROM cartao_faturas cf
        WHERE cf.loja_id=$1
        ORDER BY cf.importado_em DESC
        LIMIT 200
      `,[Number(req.user.lojaId)]);

      // Atualizar status automático baseado em classificação dos itens
      const rowsComStatus = rows.map(r => {
        const tot  = parseInt(r.itens_total || 0);
        const cls  = parseInt(r.itens_classificados || 0);
        let statusAuto = r.status;
        if (r.status !== 'PAGA') {
          if (tot === 0 || cls === 0) statusAuto = 'IMPORTADA';
          else if (cls >= tot)        statusAuto = 'CLASSIFICADA';
          else                        statusAuto = 'CLASSIFICANDO';
        }
        return { ...r, status: statusAuto,
                 pct_classificado: tot > 0 ? Math.round(cls/tot*100) : 0 };
      });


      // KPIs
      const total        = rowsComStatus.length;
      const importadas   = rowsComStatus.filter(r => r.status === 'IMPORTADA').length;
      const classificando= rowsComStatus.filter(r => r.status === 'CLASSIFICANDO').length;
      const classif      = rowsComStatus.filter(r => r.status === 'CLASSIFICADA').length;
      const pagas        = rowsComStatus.filter(r => r.status === 'PAGA').length;
      const valorAberto  = rowsComStatus
        .filter(r => r.status !== 'PAGA')
        .reduce((s, r) => s + parseFloat(r.valor_total || 0), 0);
      const valorPago    = rowsComStatus
        .filter(r => r.status === 'PAGA')
        .reduce((s, r) => s + parseFloat(r.valor_total || 0), 0);
      const vencidas     = rowsComStatus.filter(r =>
        r.vencimento && r.vencimento < new Date().toISOString().slice(0,10)
        && r.status !== 'PAGA').length;

      res.json({
        ok: true,
        data: rowsComStatus,
        kpis: { total, importadas, classificando, classif, pagas,
                valorAberto, valorPago, vencidas }
      });
    } catch(e) {
      console.error('[dre/cartao-faturas]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // POST /api/dre/cartao-faturas/verificar — verifica duplicidade ANTES de importar
  r.post('/cartao-faturas/verificar', autenticar(), async (req, res) => {
    const { hash_fatura, cartao, competencia, valor_total, qtd_itens } = req.body;
    try {
      let existing = null;

      // Prioridade 1: hash da fatura (cartão+competência+valor+vencimento+qtd — sem nome do arquivo)
      if (hash_fatura) {
        const r1 = await pool.query(
          `SELECT id, cartao, competencia, valor_total, importado_em, situacao, status
           FROM cartao_faturas WHERE hash_fatura = $1 LIMIT 1`,
          [hash_fatura]
        );
        if (r1.rows.length) existing = r1.rows[0];
      }

      // Prioridade 2: cartão + competência + valor + qtd_itens (sem nome de arquivo)
      // qtd_itens diferente = pode ser fatura diferente do mesmo mês — não bloquear automaticamente
      if (!existing && cartao && competencia && valor_total != null) {
        const qtd = parseInt(qtd_itens || 0);
        const r2 = await pool.query(
          `SELECT id, cartao, competencia, valor_total, qtd_itens, importado_em, situacao, status
           FROM cartao_faturas
           WHERE cartao = $1 AND competencia = $2 AND ABS(valor_total - $3) < 0.02
             AND ($4 = 0 OR qtd_itens = $4)
           ORDER BY importado_em DESC LIMIT 1`,
          [cartao, competencia, parseFloat(valor_total), qtd]
        );
        if (r2.rows.length) existing = r2.rows[0];
      }

      if (existing) {
        return res.json({
          ok: true,
          duplicata: true,
          fatura: {
            id:          existing.id,
            cartao:      existing.cartao,
            competencia: existing.competencia,
            valor_total: existing.valor_total,
            importado_em:existing.importado_em,
            situacao:    existing.situacao,
            status:      existing.status,
          }
        });
      }

      res.json({ ok: true, duplicata: false });
    } catch(e) {
      console.error('[dre/verificar-fatura]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // PATCH /api/dre/cartao-faturas/sincronizar-categorias — sincroniza classificações DRE → cartao_fatura_itens
  r.patch('/cartao-faturas/sincronizar-categorias', autenticar(), async (req, res) => {
    const { itens } = req.body; // [{ faturaCC, hash_item, categoria, fatura_id? }]
    if (!Array.isArray(itens) || !itens.length) return res.json({ ok: true, atualizados: 0 });
    try {
      let atualizados = 0;
      for (const it of itens) {
        if (!it.hash_item || it.categoria===undefined) continue;
        // Fix 6.7-J: aceitar fatura_id direta (mais preciso que busca por faturaCC)
        let faturaId = it.fatura_id ? parseInt(it.fatura_id) : null;
        if (it.faturaCC && !faturaId) {
          const mMatch = it.faturaCC.match(/CC_(\d{2})_(\d{4})(?:_(.+))?/);
          if (mMatch) {
            const comp = `${mMatch[1]}/${mMatch[2]}`;
            const band = (mMatch[3] || '').replace(/_/g,' ');
            const lojaId=Number(req.user?.lojaId);
            const fRes = await pool.query(
              `SELECT id FROM cartao_faturas WHERE competencia=$1 AND loja_id=$2
               ${band ? "AND (bandeira ILIKE $3 OR cartao ILIKE $3)" : ''}
               ORDER BY importado_em DESC LIMIT 1`,
              band ? [comp,lojaId,`%${band}%`] : [comp,lojaId]
            );
            if (fRes.rows.length) faturaId = fRes.rows[0].id;
          }
        }
        if (!faturaId) continue;
        const lojaId=Number(req.user?.lojaId);
        const itemQ=await pool.query(`
          SELECT cfi.id,cfi.descricao,cf.competencia
          FROM cartao_fatura_itens cfi
          JOIN cartao_faturas cf ON cf.id=cfi.fatura_id
          WHERE cfi.fatura_id=$1 AND cfi.hash_item=$2 AND COALESCE(cfi.removido,false)=false
            AND cfi.loja_id=$3 AND cf.loja_id=$3
          LIMIT 1
        `,[faturaId,it.hash_item,lojaId]);
        if(itemQ.rows[0]&&await bloquearSeFechado(itemQ.rows[0].competencia,lojaId))return res.status(423).json({ok:false,erro:'Reabra o mês da fatura antes de reclassificar.'});
        const descricaoItem=itemQ.rows[0]?.descricao||'';
        const chaveNorm=_normalizarDescricaoCartao(descricaoItem);
        // Atualizar somente o item da loja atual.
        const upd = await pool.query(
          `UPDATE cartao_fatura_itens SET categoria_dre=$1,descricao_norm=$4,
             dados_json=COALESCE(dados_json,'{}'::jsonb)||jsonb_build_object('_categoriaEditada',true,'_categoriaEditadaEm',NOW(),'_categoriaEditadaPor',$6::int)
           WHERE fatura_id=$2 AND hash_item=$3 AND COALESCE(removido,false)=false AND loja_id=$5`,
          [it.categoria, faturaId, it.hash_item, chaveNorm||null, lojaId,req.user?.id||null]
        );
        atualizados += upd.rowCount;
        if(upd.rowCount && descricaoItem && it.categoria){
          await _aprenderRegraCartao(lojaId,descricaoItem,it.categoria);
        }
        // Recalcular status da fatura após atualizar categoria
        const { rows: cnt } = await pool.query(`
          SELECT COUNT(*) FILTER (WHERE categoria_dre IS NOT NULL AND categoria_dre <> '') AS cls,
                 COUNT(*) AS tot
          FROM cartao_fatura_itens WHERE fatura_id=$1 AND loja_id=$2 AND COALESCE(removido,false)=false`, [faturaId,Number(req.user?.lojaId)]);
        if (cnt.length) {
          const cls2 = parseInt(cnt[0].cls), tot2 = parseInt(cnt[0].tot);
          const newStatus = tot2 === 0 ? 'IMPORTADA' : cls2 >= tot2 ? 'CLASSIFICADA' : 'CLASSIFICANDO';
          await pool.query(
            `UPDATE cartao_faturas SET status=$1 WHERE id=$2 AND loja_id=$3 AND status != 'PAGA'`,
            [newStatus, faturaId, Number(req.user?.lojaId)]
          ).catch(()=>{});
        }
      }
      res.json({ ok: true, atualizados });
    } catch(e) {
      console.error('[sincronizar-categorias]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // POST /api/dre/cartao-faturas — registra nova fatura ou reprocessa existente
  r.post('/cartao-faturas', autenticar(), async (req, res) => {
    const { cartao, bandeira, competencia, valor_total, qtd_itens,
            arquivo_nome, hash_fatura, fatura_id_ref, itens, sessao_id,
            reprocessar, fatura_existente_id } = req.body;

    if (!cartao || !/^(0[1-9]|1[0-2])\/\d{4}$/.test(String(competencia)) || !Array.isArray(itens) || !itens.length || itens.length>500 || itens.some(it=>!Number.isFinite(Number(it.valor))))
      return res.status(400).json({ ok: false, erro: 'cartao e competencia são obrigatórios' });

    let client;
    try {
      const uid  = req.user?.id || null;
      const lojaId = Number(req.user?.lojaId);
      const agora = new Date().toISOString();
      const mesesImportados=new Set([competencia,...itens.map(it=>it.transacao?.mes).filter(Boolean)]);
      for(const m of mesesImportados)if(await bloquearSeFechado(m,lojaId))return res.status(423).json({ok:false,erro:'Reabra o mês '+m+' antes de importar a fatura.'});
      await _backfillRegrasCartaoLoja(lojaId);
      const regrasCartao = await _regrasCartaoMap(lojaId);
      client=await pool.connect();
      await client.query('BEGIN');

      // ── REPROCESSAMENTO ────────────────────────────────────────────────────
      if (reprocessar && fatura_existente_id) {
        const existRes = await client.query(
          `SELECT id, log_json, valor_total FROM cartao_faturas WHERE id = $1 AND loja_id=$2 FOR UPDATE`,
          [fatura_existente_id,lojaId]
        );
        if (!existRes.rows.length) {await client.query('ROLLBACK');return res.status(404).json({ ok: false, erro: 'Fatura não encontrada' });}

        const faturaId   = fatura_existente_id;
        const logAtual   = existRes.rows[0].log_json || [];

        // Atualizar fatura (preserva status e vínculos)
        await client.query(`
          UPDATE cartao_faturas SET
            valor_total   = $1,
            qtd_itens     = $2,
            arquivo_nome  = COALESCE($3, arquivo_nome),
            hash_fatura   = COALESCE($4, hash_fatura),
            situacao      = 'REPROCESSADA',
            log_json      = $5::jsonb,
            atualizado_em = NOW()
          WHERE id = $6 AND loja_id=$7
        `, [parseFloat(valor_total || 0), parseInt(qtd_itens || 0),
            arquivo_nome || null, hash_fatura || null,
            JSON.stringify([...logAtual, { acao:'REPROCESSADA', em: agora, usuario_id: uid, arquivo: arquivo_nome || null }]),
            faturaId, lojaId]);

        // Reconciliar itens: preservar categorias dos existentes, inserir novos, marcar removidos
        let novos = 0, mantidos = 0, removidos = 0;

        if (itens && itens.length) {
          // Itens existentes com hash
          const existItems = await client.query(
            `SELECT id, hash_item, categoria_dre FROM cartao_fatura_itens
             WHERE fatura_id = $1 AND loja_id=$2 AND COALESCE(removido,false)=false`,
            [faturaId,lojaId]
          );
          const existMap = new Map(existItems.rows.map(r => [r.hash_item, r]));
          const novosHashes = new Set();

          for (const it of itens.slice(0, 500)) {
            const h = _hashItem(it);
            novosHashes.add(h);
            if (existMap.has(h)) {
              mantidos++;
            } else {
              // Item novo: regra recorrente aprendida pelo usuário tem prioridade
              // sobre heurísticas do parser.
              const descricao = it.descricao || it.lancamento || '';
              const chaveNorm = _normalizarDescricaoCartao(descricao);
              const catExist = regrasCartao.get(chaveNorm) || it.categoria || null;
              await client.query(`
                INSERT INTO cartao_fatura_itens
                  (fatura_id, data_compra, descricao, valor, categoria_dre, portador, hash_item,loja_id,descricao_norm,dados_json)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                ON CONFLICT (fatura_id, hash_item) WHERE hash_item IS NOT NULL DO UPDATE
                  SET removido = false,
                      descricao_norm = COALESCE(cartao_fatura_itens.descricao_norm, EXCLUDED.descricao_norm),
                      categoria_dre = COALESCE(cartao_fatura_itens.categoria_dre, EXCLUDED.categoria_dre)
              `, [faturaId, it.data || null, descricao,
                  parseFloat(it.valor || 0),
                  catExist, it.portador || null, h, lojaId, chaveNorm||null,JSON.stringify(it.transacao||null)]);
              novos++;
            }
          }

          // Marcar removidos (itens que não vieram na nova importação)
          for (const [h, row] of existMap) {
            if (!novosHashes.has(h)) {
              await client.query(
                `UPDATE cartao_fatura_itens SET removido=true WHERE id=$1 AND loja_id=$2`,
                [row.id,lojaId]
              );
              removidos++;
            }
          }

          // Atualizar situação se houve diferenças
          if (novos > 0 || removidos > 0) {
            await client.query(
              `UPDATE cartao_faturas SET situacao='COM_DIFERENCAS' WHERE id=$1 AND loja_id=$2`,
              [faturaId,lojaId]
            );
          }
        }

        await client.query('COMMIT');
        return res.json({
          ok: true, id: faturaId, reprocessado: true,
          novos, mantidos, removidos,
          msg: `Reprocessado: ${mantidos} mantidos, ${novos} novos, ${removidos} removidos.`
        });
      }

      // ── NOVA IMPORTAÇÃO ────────────────────────────────────────────────────
      const { rows } = await client.query(`
        INSERT INTO cartao_faturas
          (cartao, bandeira, competencia, valor_total, qtd_itens,
           arquivo_nome, hash_fatura, fatura_id_ref, possivel_duplicidade,
           sessao_id, usuario_id, status, situacao, log_json,loja_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,'IMPORTADA','NORMAL',$11,$12)
        RETURNING id
      `, [cartao, bandeira || null, competencia,
          parseFloat(valor_total || 0), parseInt(qtd_itens || 0),
          arquivo_nome || null, hash_fatura || null, fatura_id_ref || null,
          sessao_id || null, uid,
          JSON.stringify([{ acao:'IMPORTADA', em: agora, usuario_id: uid, arquivo: arquivo_nome || null }]), lojaId]);

      const faturaDbId = rows[0].id;

      if (itens && itens.length) {
        for (const it of itens.slice(0, 500)) {
          const h = _hashItem(it);
          const descricao=it.descricao || it.lancamento || '';
          const chaveNorm=_normalizarDescricaoCartao(descricao);
          const catRecorrente=regrasCartao.get(chaveNorm) || it.categoria || null;
          await client.query(`
            INSERT INTO cartao_fatura_itens
              (fatura_id, data_compra, descricao, valor, categoria_dre, portador, hash_item,loja_id,descricao_norm,dados_json)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT (fatura_id, hash_item) WHERE hash_item IS NOT NULL DO NOTHING
          `, [faturaDbId, it.data || null, descricao,
              parseFloat(it.valor || 0),
              catRecorrente, it.portador || null, h, lojaId, chaveNorm||null,JSON.stringify(it.transacao||null)]);
        }
      }

      const pendentesClassificacao=await client.query(`
        SELECT COUNT(*)::int AS n FROM cartao_fatura_itens
        WHERE fatura_id=$1 AND loja_id=$2 AND COALESCE(removido,false)=false
          AND COALESCE(TRIM(categoria_dre),'')=''
      `,[faturaDbId,lojaId]);
      const nPend=Number(pendentesClassificacao.rows[0]?.n||0);
      if(nPend===0 && itens?.length){
        await client.query(`UPDATE cartao_faturas SET status='CLASSIFICADA',atualizado_em=NOW() WHERE id=$1 AND loja_id=$2`,[faturaDbId,lojaId]);
      } else if(nPend>0){
        await client.query(`UPDATE cartao_faturas SET status='CLASSIFICANDO',atualizado_em=NOW() WHERE id=$1 AND loja_id=$2`,[faturaDbId,lojaId]);
      }
      await client.query('COMMIT');
      res.json({ ok: true, id: faturaDbId, reprocessado: false, pendentes_classificacao:nPend });
    } catch(e) {
      if(client) await client.query('ROLLBACK');
      console.error('[dre/cartao-faturas POST]', e.message);
      res.status(e.code==='23505'?409:500).json({ ok: false, erro:e.code==='23505'?'Esta fatura já foi importada. Abra as pendências da fatura existente.':e.message });
    } finally {if(client)client.release();}
  });


  r.get('/cartao-faturas/lancamentos', async(req,res)=>{
    try {
      const lojaId=Number(req.user?.lojaId);
      const {rows}=await pool.query(`SELECT i.*,f.fatura_id_ref,f.bandeira,f.cartao,f.competencia,f.arquivo_nome
        FROM cartao_fatura_itens i JOIN cartao_faturas f ON f.id=i.fatura_id
        WHERE i.loja_id=$1 AND f.loja_id=$1 AND COALESCE(i.removido,false)=false
        ORDER BY f.importado_em,i.id`,[lojaId]);
      res.json({ok:true,data:rows});
    }catch(e){res.status(500).json({ok:false,erro:e.message});}
  });

  // GET /api/dre/cartao-faturas/:id/itens — itens de uma fatura específica
  r.get('/cartao-faturas/:id/itens', autenticar(), async (req, res) => {
    try {
      const lojaId=Number(req.user?.lojaId);
      const { rows } = await pool.query(`
        SELECT cfi.id, cfi.data_compra, cfi.descricao, cfi.valor, cfi.categoria_dre, cfi.portador, cfi.hash_item, cfi.removido, cfi.dados_json, cf.fatura_id_ref, cf.cartao, cf.bandeira, cf.competencia
        FROM cartao_fatura_itens cfi
        JOIN cartao_faturas cf ON cf.id=cfi.fatura_id
        WHERE cfi.fatura_id = $1 AND cfi.loja_id=$2 AND cf.loja_id=$2 AND COALESCE(cfi.removido,false)=false
        ORDER BY cfi.data_compra, cfi.id
      `, [req.params.id,lojaId]);
      res.json({ ok: true, data: rows });
    } catch(e) {
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // PATCH /api/dre/cartao-faturas/marcar-paga-por-ref — usado pelo vínculo
  // automático (extrato x fatura), que só tem o faturaCC (fatura_id_ref) em
  // mãos, não o id numérico. Best-effort: se não achar a fatura, não é erro
  // (pode ser uma fatura que nunca foi registrada em cartao_faturas).
  r.patch('/cartao-faturas/marcar-paga-por-ref', autenticar(), async (req, res) => {
    const uid = req.user?.id || null;
    const { fatura_id_ref, data_pagamento, origem } = req.body || {};
    if (!fatura_id_ref) return res.status(400).json({ ok: false, erro: 'fatura_id_ref é obrigatório' });
    try {
      const { rows } = await pool.query(
        `SELECT id, status, log_json FROM cartao_faturas WHERE fatura_id_ref=$1 LIMIT 1`, [fatura_id_ref]
      );
      if (!rows.length) return res.json({ ok: true, encontrada: false });
      if (rows[0].status === 'PAGA') return res.json({ ok: true, encontrada: true, jaEstava: true });
      const log = [...(rows[0].log_json||[]),
                   { acao:'PAGA_AUTO', em: new Date().toISOString(), usuario_id: uid, origem: origem||'vinculo_automatico' }];
      await pool.query(`
        UPDATE cartao_faturas SET
          status='PAGA', data_pagamento=COALESCE($1::date, NOW()::DATE),
          usuario_pagamento=$2, log_json=$3, atualizado_em=NOW()
        WHERE id=$4
      `, [data_pagamento||null, uid, JSON.stringify(log), rows[0].id]);
      res.json({ ok: true, encontrada: true });
    } catch(e) {
      console.error('[cf/marcar-paga-por-ref]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // PATCH /api/dre/cartao-faturas/:id/pagar — marca como paga
  r.patch('/cartao-faturas/:id/pagar', autenticar(), async (req, res) => {
    const uid = req.user?.id || null;
    const agora = new Date().toISOString();
    try {
      const { rows } = await pool.query(
        `SELECT log_json FROM cartao_faturas WHERE id=$1`, [req.params.id]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
      const log = [...(rows[0].log_json||[]),
                   { acao:'PAGA', em: agora, usuario_id: uid }];
      await pool.query(`
        UPDATE cartao_faturas SET
          status='PAGA', data_pagamento=NOW()::DATE,
          usuario_pagamento=$1, log_json=$2, atualizado_em=NOW()
        WHERE id=$3
      `, [uid, JSON.stringify(log), req.params.id]);
      res.json({ ok: true });
    } catch(e) {
      console.error('[cf/pagar]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // PATCH /api/dre/cartao-faturas/:id/reabrir — volta para CLASSIFICADA
  r.patch('/cartao-faturas/:id/reabrir', autenticar(), async (req, res) => {
    const uid = req.user?.id || null;
    const agora = new Date().toISOString();
    try {
      const { rows } = await pool.query(
        `SELECT log_json FROM cartao_faturas WHERE id=$1`, [req.params.id]
      );
      if (!rows.length) return res.status(404).json({ ok:false, erro:'Não encontrado' });
      const log = [...(rows[0].log_json||[]),
                   { acao:'REABERTA', em: agora, usuario_id: uid }];
      await pool.query(`
        UPDATE cartao_faturas SET
          status='CLASSIFICADA', data_pagamento=NULL,
          usuario_pagamento=NULL, log_json=$1, atualizado_em=NOW()
        WHERE id=$2
      `, [JSON.stringify(log), req.params.id]);
      res.json({ ok: true });
    } catch(e) {
      console.error('[cf/reabrir]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // PATCH /api/dre/cartao-faturas/:id/status — atualiza status (mantido por compatibilidade)
  r.patch('/cartao-faturas/:id/status', autenticar(), async (req, res) => {
    const { status } = req.body;
    if (!['IMPORTADA','CLASSIFICANDO','CLASSIFICADA','PAGA'].includes(status))
      return res.status(400).json({ ok: false, erro: 'status inválido' });
    try {
      await pool.query(`
        UPDATE cartao_faturas SET status=$1, atualizado_em=NOW() WHERE id=$2
      `, [status, req.params.id]);
      res.json({ ok: true });
    } catch(e) {
      res.status(500).json({ ok: false, erro: e.message });
    }
  });


  // POST /api/dre/cartao-faturas/reconstruir — backfill de cartao_faturas a partir das sessões DRE
  r.post('/cartao-faturas/reconstruir', autenticar(), async (req, res) => {
    try {
      // 1) Buscar todas as sessões com seus dados_json
      const { rows: sessoes } = await pool.query(
        `SELECT id, mes_ref, dados_json FROM dre_sessoes WHERE dados_json IS NOT NULL ORDER BY mes_ref`
      );

      // 2) Extrair lançamentos CC e agrupar por faturaCC
      const grupos = {}; // faturaCC → { cartao, bandeira, competencia, itens[] }
      for (const s of sessoes) {
        const txs = s.dados_json?.transactions || [];
        for (const t of txs) {
          const fid = t.faturaCC;
          if (!fid || t.fonte !== 'CC') continue;
          if (!grupos[fid]) {
            // Extrair competência do faturaCC (ex: CC_05_2026_Caixa → 05/2026)
            const mMatch = fid.match(/CC_(\d{2})_(\d{4})/);
            const comp = mMatch ? `${mMatch[1]}/${mMatch[2]}` : s.mes_ref;
            grupos[fid] = {
              faturaCC:    fid,
              cartao:      t.bandeira || fid.replace(/CC_\d{2}_\d{4}_?/,'') || 'Cartão',
              bandeira:    t.bandeira || null,
              competencia: comp,
              itens: [],
            };
          }
          grupos[fid].itens.push({
            data:      t.data       || null,
            descricao: t.lancamento || t.razaoSocial || '',
            valor:     t.valor,
            categoria: t.categoria  || null,
            portador:  t.portador   || null,
          });
        }
      }

      // 2b) Órfãos: lançamentos CC que NUNCA passaram pela tela de revisão de
      // fatura (abrirRevisaoCC → confirmar), então nunca ganharam faturaCC.
      // São exatamente os que "Status Cartões" não reconhece como enviados,
      // mesmo já estando no DRE — a grade só lê cartao_faturas, nunca TXS.
      // Agrupa por cartão normalizado (banco + 4 últimos dígitos) + mês da
      // fatura, com chave estável (idempotente: rodar de novo não duplica).
      for (const s of sessoes) {
        const txs = s.dados_json?.transactions || [];
        for (const t of txs) {
          if (t.fonte !== 'CC' || t.faturaCC) continue; // só órfãos
          const { banco, final, chave } = _normalizarCartao(t.portador || t.bandeira || '');
          const comp = t.mesCaixa || t.mes || s.mes_ref;
          if (!comp) continue;
          const fid = `ORFAO_${chave}_${comp.replace('/', '_')}`;
          if (!grupos[fid]) {
            grupos[fid] = {
              faturaCC:    fid,
              cartao:      `${banco} final ${final}`,
              bandeira:    banco,
              competencia: comp,
              itens: [],
              _orfao: true,
            };
          }
          grupos[fid].itens.push({
            data: t.data || null, descricao: t.lancamento || t.razaoSocial || '',
            valor: t.valor, categoria: t.categoria || null, portador: t.portador || null,
          });
        }
      }

      const agora = new Date().toISOString();
      let faturasCriadas = 0, faturasIgnoradas = 0, itensCriados = 0, itensIgnorados = 0;

      for (const [fid, g] of Object.entries(grupos)) {
        const valorTotal = g.itens.reduce((s, i) => s + Math.abs(parseFloat(i.valor || 0)), 0);
        const qtdItens   = g.itens.length;

        // 3) Verificar se já existe por fatura_id_ref (campo que guarda o faturaCC)
        const exists = await pool.query(
          `SELECT id FROM cartao_faturas WHERE fatura_id_ref = $1 LIMIT 1`,
          [fid]
        );

        let faturaDbId;
        if (exists.rows.length) {
          faturaDbId = exists.rows[0].id;
          faturasIgnoradas++;
        } else {
          // 4) Criar fatura
          const ins = await pool.query(`
            INSERT INTO cartao_faturas
              (cartao, bandeira, competencia, valor_total, qtd_itens,
               arquivo_nome, fatura_id_ref, status, situacao, log_json, usuario_id)
            VALUES ($1,$2,$3,$4,$5,'Reconstruído do DRE',$6,'IMPORTADA','RECONSTRUIDA',$7,$8)
            RETURNING id
          `, [
            g.cartao, g.bandeira, g.competencia,
            valorTotal, qtdItens, fid,
            JSON.stringify([{ acao:'BACKFILL', em: agora, origem: 'dre_sessoes' }]),
            req.user?.id || null,
          ]);
          faturaDbId = ins.rows[0].id;
          faturasCriadas++;
        }

        // 5) Inserir itens ausentes
        for (const it of g.itens.slice(0, 500)) {
          const h = _hashItem(it);
          const r2 = await pool.query(
            `SELECT id FROM cartao_fatura_itens WHERE fatura_id=$1 AND hash_item=$2 LIMIT 1`,
            [faturaDbId, h]
          );
          if (r2.rows.length) { itensIgnorados++; continue; }
          await pool.query(`
            INSERT INTO cartao_fatura_itens
              (fatura_id, data_compra, descricao, valor, categoria_dre, portador, hash_item)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
            ON CONFLICT (fatura_id, hash_item) WHERE hash_item IS NOT NULL DO NOTHING
          `, [faturaDbId, it.data, it.descricao, parseFloat(it.valor || 0),
              it.categoria || null, it.portador || null, h]);
          itensCriados++;
        }
      }

      res.json({
        ok: true,
        faturasCriadas, faturasIgnoradas, itensCriados, itensIgnorados,
        msg: `${faturasCriadas} fatura(s) criada(s), ${faturasIgnoradas} já existiam, ${itensCriados} itens inseridos.`,
      });
    } catch(e) {
      console.error('[dre/cartao-faturas/reconstruir]', e.message);
      res.status(500).json({ ok: false, erro: e.message });
    }
  });

  // ── Helper: normaliza o texto de portador/bandeira em (banco, últimos 4
  // dígitos) — o mesmo cartão físico chega com grafia diferente conforme o
  // caminho de importação usado ("C6 (Final 7090)" vs "C6 RAFAEL ANJOS
  // (Final 7090)"), o que fragmentava o agrupamento por cartão.
  function _normalizarCartao(portadorRaw) {
    const p  = String(portadorRaw || '').replace(/\s+/g, ' ').trim();
    const up = p.toUpperCase();
    const m4 = p.match(/(\d{4})(?!.*\d{4})/); // último grupo de 4 dígitos na string
    const final = m4 ? m4[1] : 'SN';
    let banco = 'Outro';
    if (up.includes('C6')) banco = 'C6';
    else if (up.includes('CAIXA')) banco = 'Caixa';
    else if (up.includes('ITA')) banco = 'Itaú';
    else if (/XXXX\.XXXX\.\d{4}/.test(p)) banco = 'Itaú'; // formato mascarado do Itaú Empresas
    return { banco, final, chave: `${banco}_${final}` };
  }

  function _normalizarDescricaoCartao(v) {
    return String(v||'')
      .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
      .toUpperCase()
      .replace(/\b(PARC|PARCELA)\s*\d+\s*(?:\/|DE)\s*\d+\b/g,' ')
      .replace(/\b\d{1,2}\s*\/\s*\d{1,2}\b/g,' ')
      .replace(/\b\d{2}\/\d{2}(?:\/\d{2,4})?\b/g,' ')
      .replace(/\s+-\s+[A-Z]{2}\b$/g,' ')
      .replace(/[^A-Z0-9 ]/g,' ')
      .replace(/\s+/g,' ')
      .trim()
      .slice(0,160);
  }

  async function _backfillRegrasCartaoLoja(lojaId) {
    const lid=Number(lojaId);
    const {rows:hist}=await pool.query(`
      SELECT descricao,categoria_dre
      FROM cartao_fatura_itens
      WHERE loja_id=$1 AND COALESCE(removido,false)=false
        AND COALESCE(TRIM(descricao),'')<>'' AND COALESCE(TRIM(categoria_dre),'')<>''
      ORDER BY id DESC LIMIT 5000
    `,[lid]);
    const grupos=new Map();
    for(const h of hist){
      const chave=_normalizarDescricaoCartao(h.descricao);
      if(!chave) continue;
      if(!grupos.has(chave)) grupos.set(chave,{descricao:h.descricao,cats:new Set()});
      grupos.get(chave).cats.add(String(h.categoria_dre));
    }
    for(const [chave,g] of grupos){
      const cats=[...g.cats];
      await pool.query(`
        INSERT INTO cartao_classificacao_regras
          (loja_id,chave_norm,descricao_exemplo,categoria_dre,ambiguo,usos)
        VALUES($1,$2,$3,$4,$5,1)
        ON CONFLICT(loja_id,chave_norm) DO NOTHING
      `,[lid,chave,String(g.descricao||'').slice(0,240),cats.length===1?cats[0]:null,cats.length!==1]);
    }
  }

  async function _regrasCartaoMap(lojaId) {
    const {rows}=await pool.query(`
      SELECT chave_norm,categoria_dre,ambiguo
      FROM cartao_classificacao_regras
      WHERE loja_id=$1 AND ambiguo=false AND COALESCE(categoria_dre,'')<>''
    `,[Number(lojaId)]);
    return new Map(rows.map(r=>[String(r.chave_norm),String(r.categoria_dre)]));
  }

  async function _aprenderRegraCartao(lojaId, descricao, categoria) {
    const chave=_normalizarDescricaoCartao(descricao);
    if(!chave || !categoria) return {chave:null,ambiguo:false,aplicados:0};
    const {rows}=await pool.query(`
      SELECT id,categoria_dre,ambiguo FROM cartao_classificacao_regras
      WHERE loja_id=$1 AND chave_norm=$2 LIMIT 1
    `,[Number(lojaId),chave]);
    let ambiguo=false;
    if(!rows.length){
      await pool.query(`
        INSERT INTO cartao_classificacao_regras(loja_id,chave_norm,descricao_exemplo,categoria_dre,ambiguo,usos)
        VALUES($1,$2,$3,$4,false,1)
      `,[Number(lojaId),chave,String(descricao||'').slice(0,240),categoria]);
    } else if(rows[0].ambiguo || (rows[0].categoria_dre && rows[0].categoria_dre!==categoria)){
      ambiguo=true;
      await pool.query(`
        UPDATE cartao_classificacao_regras
        SET ambiguo=true,categoria_dre=NULL,usos=usos+1,descricao_exemplo=$3,atualizado_em=NOW()
        WHERE loja_id=$1 AND chave_norm=$2
      `,[Number(lojaId),chave,String(descricao||'').slice(0,240)]);
    } else {
      await pool.query(`
        UPDATE cartao_classificacao_regras
        SET categoria_dre=$3,ambiguo=false,usos=usos+1,descricao_exemplo=$4,atualizado_em=NOW()
        WHERE loja_id=$1 AND chave_norm=$2
      `,[Number(lojaId),chave,categoria,String(descricao||'').slice(0,240)]);
    }
    if(ambiguo) return {chave,ambiguo:true,aplicados:0};

    const {rows:pendentes}=await pool.query(`
      SELECT cfi.id,cfi.fatura_id,cfi.descricao
      FROM cartao_fatura_itens cfi
      JOIN cartao_faturas cf ON cf.id=cfi.fatura_id
      WHERE cf.loja_id=$1 AND cfi.loja_id=$1
        AND COALESCE(cfi.removido,false)=false
        AND COALESCE(TRIM(cfi.categoria_dre),'')=''
      LIMIT 1000
    `,[Number(lojaId)]);
    const ids=pendentes.filter(x=>_normalizarDescricaoCartao(x.descricao)===chave).map(x=>Number(x.id));
    if(ids.length){
      await pool.query(`
        UPDATE cartao_fatura_itens
        SET categoria_dre=$2,descricao_norm=$3
        WHERE loja_id=$1 AND id = ANY($4::bigint[])
      `,[Number(lojaId),categoria,chave,ids]);
      const faturas=[...new Set(pendentes.filter(x=>ids.includes(Number(x.id))).map(x=>Number(x.fatura_id)))];
      for(const fid of faturas){
        await pool.query(`
          UPDATE cartao_faturas cf SET status=CASE
            WHEN cf.status='PAGA' THEN 'PAGA'
            WHEN NOT EXISTS (SELECT 1 FROM cartao_fatura_itens i WHERE i.fatura_id=cf.id AND COALESCE(i.removido,false)=false AND COALESCE(TRIM(i.categoria_dre),'')='') THEN 'CLASSIFICADA'
            ELSE 'CLASSIFICANDO' END,
            atualizado_em=NOW()
          WHERE cf.id=$1 AND cf.loja_id=$2
        `,[fid,Number(lojaId)]).catch(()=>{});
      }
    }
    return {chave,ambiguo:false,aplicados:ids.length};
  }

  // ── Helper: hash de item de fatura ──────────────────────────────────────────
  function _hashItem(it) {
    const desc  = (it.descricao || it.lancamento || '').toUpperCase()
                    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
                    .replace(/[^A-Z0-9 ]/g,'').replace(/\s+/g,' ').trim();
    const data  = (it.data || '').slice(0,10);
    const valor = Math.round(parseFloat(it.valor || 0) * 100);
    const parc  = (it.parcela || '').toString().trim();
    return `${data}|${desc}|${valor}|${parc}`;
  }


  // ── Helpers ────────────────────────────────────────────────────────────────

  function parseOFX(text) {
    const getGlobal = tag => {
      const r = String(text||'').match(new RegExp('<'+tag+'>([^<\\n\\r]+)','i'));
      return r ? r[1].trim() : '';
    };
    const bankId = getGlobal('BANKID');
    const acctId = getGlobal('ACCTID');
    const bankName = bankId === '290' ? 'PagBank' : bankId === '0341' || bankId === '341' ? 'Itaú' : ('Banco '+(bankId||'não identificado'));
    const contaBancaria = [bankName, acctId].filter(Boolean).join(' · ');
    // Prefixos de operação bancária — o que vem após é o favorecido
    const OFX_PREF = [
      'PAGAMENTOS PIX QR-CODE','PAGAMENTOS PIX','PAGAMENTOS TRANSF CC ITAU','PAGAMENTOS TRANSF CC',
      'PAGAMENTOS TRANSF','PAGAMENTOS BOLETO','PAGAMENTOS ',
      'PIX RECEBIDO','PIX ENVIADO','PIX QR CODE RECEBIDO','PIX QR CODE',
      'TED RECEBIDA','TED ENVIADA','DOC RECEBIDO','DOC ENVIADO',
      'RECEBIMENTO REDE','RECEBIMENTOS','RECEBIMENTO',
      'DEBITO AUTOMATICO','DEBITO EM CONTA',
      'TRANSFERENCIA ENTRE CONTAS','TRANSFERENCIA',
    ];
    function splitMemo(memo) {
      // 1. CNPJ/CPF no final — extrai razão social do bloco antes do doc
      const docRe = /^(.*?)\s+([A-Z][A-Z0-9 .&'\/\-]{3,}?)\s+(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2})\s*$/;
      const dm = docRe.exec(memo);
      if (dm) {
        const lancamento  = dm[1].trim();
        const razaoRaw    = dm[2].trim();
        const cnpjDoc     = dm[3].replace(/\D/g, ''); // só dígitos para lookup
        const razaoSocial = razaoRaw.replace(/^(PAGO|ENVIADO|DEVOLVIDO|RECEBIDO|DA)\s+/i, '').trim();
        return { lancamento, razaoSocial, cnpjDoc };
      }
      // 2. Prefixo bancário conhecido
      const up = memo.toUpperCase();
      for (const p of OFX_PREF) {
        if (up.startsWith(p)) {
          const resto = memo.slice(p.length).trim();
          if (resto.length > 2) return { lancamento: p.trim(), razaoSocial: resto, cnpjDoc: '' };
          break;
        }
      }
      return { lancamento: memo, razaoSocial: '', cnpjDoc: '' };
    }

    const txRegex = /<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi;
    const result  = [];
    let m;
    while ((m = txRegex.exec(text)) !== null) {
      const bloco = m[1];
      const get   = tag => { const r = bloco.match(new RegExp(`<${tag}>([^<\\n\\r]+)`)); return r ? r[1].trim() : ''; };
      const dtRaw = get('DTPOSTED');
      const dt    = dtRaw.length >= 8 ? `${dtRaw.slice(0,4)}-${dtRaw.slice(4,6)}-${dtRaw.slice(6,8)}` : '';
      const val   = parseFloat(get('TRNAMT').replace(',', '.')) || 0;
      const memo  = get('MEMO') || get('NAME') || 'Lançamento';
      if (!val) continue;
      const mes = dt ? dt.slice(5,7) + '/' + dt.slice(0,4) : '';
      const { lancamento, razaoSocial, cnpjDoc } = splitMemo(memo);
      const fitid = get('FITID') || get('CHECKNUM') || '';
      const upMemo = String(memo||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase();
      const ehSaldoAnterior = /SALDO ANTERIOR/.test(upMemo);
      const ehSaldoDia = /SALDO TOTAL DISPONIVEL DIA/.test(upMemo);
      if (ehSaldoAnterior || ehSaldoDia) {
        result.push({
          lancamento: memo,
          razaoSocial: '',
          cnpjDoc: '',
          valor: val,
          data: dt,
          mes,
          mesCaixa: mes,
          fonte: 'OFX',
          categoria: 'Saldo bancário informativo',
          ignorar: true,
          saldoInformativo: ehSaldoAnterior ? 'abertura' : 'fechamento',
          fitid,
          bankId,
          acctId,
          banco: bankName,
          contaBancaria
        });
        continue;
      }
      let categoria = '';
      if (bankId === '290' && /^VENDAS - DISPONIVEL\b/.test(upMemo)) categoria = 'VENDAS DE MERCADORIAS';
      if (bankId === '290' && /^PIX ENVIADO - O ACOUGUE BOM BEEF VALINHOS\b/.test(upMemo)) categoria = 'Transferência entre contas';
      const ehItau = bankId === '0341' || bankId === '341';
      const ehCreditoProprioItau = ehItau && val > 0 && (
        cnpjDoc === '46237080000102'
        || /PIX RECEBIDO.*AR BOUT/.test(upMemo)
        || /AR BOUTIQUE DE CARNES LTDA/.test(upMemo)
      );
      if (ehCreditoProprioItau) categoria = 'Transferência entre contas';
      result.push({
        lancamento, razaoSocial, cnpjDoc, valor: val, data: dt, mes, mesCaixa: mes,
        fonte: 'EXTRATO', categoria, fitid, bankId, acctId, banco: bankName, contaBancaria
      });
    }
    return result;
  }

  function parseXLSXExtrato(buffer, ext) {
    const wb    = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows  = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

    if (rows.length < 2) return [];

    // Detecta cabeçalho
    const header = rows[0].map(c => String(c).toLowerCase().trim());
    const iCol = (nomes) => {
      for (const n of nomes) {
        const i = header.findIndex(h => h.includes(n));
        if (i >= 0) return i;
      }
      return -1;
    };

    const colData  = iCol(['data', 'date', 'dt']);
    const colDesc  = iCol(['histórico', 'historico', 'descri', 'memo', 'lancamento', 'lançamento']);
    const colVal   = iCol(['valor', 'value', 'montante', 'quantia']);
    const colCred  = iCol(['crédito', 'credito', 'entrada', 'credit']);
    const colDeb   = iCol(['débito', 'debito', 'saída', 'saida', 'debit']);

    const result = [];
    for (let i = 1; i < rows.length; i++) {
      const row  = rows[i];
      const desc = String(row[colDesc] ?? '').trim();
      if (!desc) continue;

      let val = 0;
      if (colVal >= 0) {
        val = parseFloat(String(row[colVal]).replace(/[^\d.,-]/g, '').replace(',', '.')) || 0;
      } else if (colCred >= 0 || colDeb >= 0) {
        const cred = parseFloat(String(row[colCred] ?? '0').replace(/[^\d.,-]/g, '').replace(',', '.')) || 0;
        const deb  = parseFloat(String(row[colDeb]  ?? '0').replace(/[^\d.,-]/g, '').replace(',', '.')) || 0;
        val = cred > 0 ? cred : -deb;
      }

      if (val === 0) continue;

      let dtStr = '';
      if (colData >= 0 && row[colData]) {
        const d = row[colData];
        if (d instanceof Date) {
          dtStr = d.toISOString().slice(0, 10);
        } else {
          // tenta parsear DD/MM/YYYY
          const parts = String(d).split('/');
          if (parts.length === 3) dtStr = `${parts[2]}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
          else dtStr = String(d).slice(0, 10);
        }
      }

      const mes = dtStr ? dtStr.slice(5, 7) + '/' + dtStr.slice(0, 4) : '';
      result.push({ lancamento: desc, valor: val, data: dtStr, mes, mesCaixa: mes, fonte: 'EXTRATO', categoria: '' });
    }
    return result;
  }

  function buildDRE(txs) {
    const grupos = {};
    for (const t of txs) {
      const cat = t.categoria || 'Sem categoria';
      if (!grupos[cat]) grupos[cat] = { total: 0, lancamentos: [] };
      grupos[cat].total += parseFloat(t.valor || 0);
      grupos[cat].lancamentos.push(t);
    }

    const receitas  = Object.entries(grupos).filter(([,v]) => v.total > 0);
    const despesas  = Object.entries(grupos).filter(([,v]) => v.total < 0);
    const totRec    = receitas.reduce((s, [,v]) => s + v.total, 0);
    const totDesp   = despesas.reduce((s, [,v]) => s + Math.abs(v.total), 0);

    return {
      receitas:  receitas.map(([cat, v]) => ({ categoria: cat, total: v.total, lancamentos: v.lancamentos })),
      despesas:  despesas.map(([cat, v]) => ({ categoria: cat, total: Math.abs(v.total), lancamentos: v.lancamentos })),
      totalReceitas:  totRec,
      totalDespesas:  totDesp,
      resultado:      totRec - totDesp,
      margemBruta:    totRec > 0 ? (((totRec - totDesp) / totRec) * 100).toFixed(2) : '0.00',
    };
  }

  // ── DELETE /royalties-errados ────────────────────────────────────────────────
  r.delete('/royalties-errados', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Apenas admin' });
    try {
      // Remove provisões automáticas com valor absurdo (>50k)
      const { rowCount } = await pool.query(
        `DELETE FROM dre_lancamentos WHERE fonte='ROYALTIES' AND ABS(valor)>50000`
      );
      res.json({ ok:true, removidos:rowCount,
        msg:`${rowCount} provisão(ões) removida(s). O sistema vai recalcular com os valores corretos.` });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  // ── DELETE /royalties/:mes ────────────────────────────────────────────────
  r.delete('/royalties/:mes', async (req, res) => {
    if (req.user?.perfil !== 'admin') return res.status(403).json({ ok:false, erro:'Apenas admin' });
    try {
      const mes = req.params.mes;
      const { rows:sessoes } = await pool.query(
        `SELECT id FROM dre_sessoes WHERE mes_ref=$1`, [mes]
      );
      if (!sessoes.length) return res.json({ ok:true, removidos:0 });
      const ids = sessoes.map(s=>s.id);
      const { rowCount } = await pool.query(
        `DELETE FROM dre_lancamentos WHERE sessao_id=ANY($1::int[]) AND fonte='ROYALTIES'`, [ids]
      );
      res.json({ ok:true, removidos:rowCount });
    } catch(e) { res.status(500).json({ ok:false, erro:e.message }); }
  });

  return r;
};
