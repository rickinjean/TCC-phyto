const express = require("express")
const axios = require("axios")
const plantRoutes = express.Router()
const dbo = require("../db/conn")
const ObjectId = require("mongodb").ObjectId

// Importar o multer para gerir o upload de ficheiros
const multer = require("multer")
const sharp = require("sharp")
const { getBucket } = require("../gridfs")
const { authenticateToken, authorizeRoles } = require("../middleware/auth")
const { escapeRegex, asyncHandler, plantaCorpo } = require("../utils")
const { paginateFind } = require("../pagination")

// Variantes com/sem acento para busca tolerante a diacríticos
const DIACRITIC_VARIANTS = {
    a: "aàáâãä", e: "eèéêë", i: "iìíîï", o: "oòóôõö",
    u: "uùúûü", c: "cç", n: "nñ", y: "yýÿ"
}

// Regex de busca que aceita qualquer combinação de caixa e acentos,
// ex.: "mamao", "Mamão" e "MAmÃO" encontram a mesma planta.
function searchRegex(term) {
    const pattern = escapeRegex(term).split("").map(ch => {
        const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
        const variants = DIACRITIC_VARIANTS[base]
        return variants ? `[${variants}]` : ch
    }).join("")
    return new RegExp(pattern, "i")
}

// Coleções de dicionário permitidas — usada como whitelist para as rotas dinâmicas.
const COLLECTIONS = [
    "fruit", "origin", "type", "propagation", "toxicity", "dificulty",
    "height", "flowercolor", "foliage", "flowering", "light", "water",
    "size", "soil", "manha", "amount", "frequency", "NPK", "season",
    "tools", "prevention", "monitoring", "station", "spacing",
    "iluminosity", "protection", "idealTemperature", "tolerance", "humidity", "lifeCycle",
    "Filo", "Classe", "Ordem", "Family", "Genero", "Especie"
]

const COLLECTIONS_SET = new Set(COLLECTIONS)

// Salvar diretamente em memória e gravar no GridFS (MongoDB), não no disco
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: function (req, file, cb) {
        const allowedMimes = ["image/jpeg", "image/pjpeg", "image/png", "image/webp", "image/gif"]
        if (allowedMimes.includes(file.mimetype)) {
            cb(null, true)
        } else {
            cb(new Error("Tipo de arquivo não permitido. Envie apenas imagens (JPG, PNG, WebP, GIF)."))
        }
    }
})

async function salvarImagensGridFS(files) {
    const bucket = getBucket()

    // Salva um buffer no GridFS e retorna o id
    function uploadBuffer(buffer, contentType, originalname) {
        return new Promise((resolve, reject) => {
            const stream = bucket.openUploadStream(originalname, {
                contentType,
                metadata: { originalname }
            })
            stream.on("error", reject)
            stream.on("finish", () => resolve(stream.id))
            stream.end(buffer)
        })
    }

    const SIZES = [400, 800, 1200, 1600]

    async function dimensionsOf(buffer) {
        try {
            const meta = await sharp(buffer).metadata()
            return { width: meta.width || 0, height: meta.height || 0 }
        } catch {
            return { width: 0, height: 0 }
        }
    }

    async function salvarOriginal(buffer, contentType, originalname) {
        const id = await uploadBuffer(buffer, contentType, originalname)
        const path = `/uploads/${id}`
        const dims = await dimensionsOf(buffer)
        return { avifPath: "", webpPath: "", path, width: dims.width, height: dims.height, sizes: null }
    }

    const images = []
    for (const file of files) {
        // Redimensiona e otimiza para a web (exceto GIF/animações), mantendo a proporção.
        // Formato único: WebP (fallback amplamente suportado). Manter AVIF aqui dobraria o
        // custo de CPU no servidor sem ganho proporcional para este projeto.
        let animated = false
        try {
            const meta = await sharp(file.buffer).metadata()
            animated = (meta.pages || 1) > 1
        } catch {
            // não é um formato de imagem suportado — salva o original
        }

        if (file.mimetype === "image/gif" || animated) {
            images.push(await salvarOriginal(file.buffer, file.mimetype, file.originalname))
            continue
        }

        const base = sharp(file.buffer).rotate()

        // Gera cada largura em WebP, em paralelo. Uma largura que falhe não derruba as demais.
        const results = await Promise.all(SIZES.map(async (sizeW) => {
            try {
                const resized = base.clone().resize({
                    width: sizeW,
                    height: sizeW,
                    fit: "inside",
                    withoutEnlargement: true
                })
                const { data: webpBuf, info } = await resized
                    .toFormat("webp", { quality: 82 })
                    .toBuffer({ resolveWithObject: true })
                const webpId = await uploadBuffer(webpBuf, "image/webp", file.originalname)
                return { sizeW, webp: `/uploads/${webpId}`, width: info.width, height: info.height }
            } catch {
                return null
            }
        }))

        const sizes = {}
        let maior = null
        for (const r of results.filter(Boolean)) {
            sizes[r.sizeW] = { webp: r.webp }
            if (!maior || r.sizeW > maior.sizeW) maior = r
        }

        // Falha total no processamento — grava o original
        if (!maior) {
            images.push(await salvarOriginal(file.buffer, file.mimetype, file.originalname))
            continue
        }

        const webpPath = maior.webp
        images.push({
            avifPath: "",
            webpPath,
            path: webpPath,
            width: maior.width,
            height: maior.height,
            sizes
        })
    }
    return images
}

function objetoIdsDeImagem(item) {
    // Aceita strings (paths) ou metas {avifPath, webpPath, path, sizes}
    const paths = []
    if (typeof item === "string") {
        paths.push(item)
    } else if (item && typeof item === "object") {
        if (typeof item.avifPath === "string") paths.push(item.avifPath)
        if (typeof item.webpPath === "string") paths.push(item.webpPath)
        if (typeof item.path === "string") paths.push(item.path)
        // Variantes responsivas (GridFS guarda cada largura como objeto separado)
        if (item.sizes && typeof item.sizes === "object") {
            for (const w of Object.values(item.sizes)) {
                if (typeof w?.avif === "string") paths.push(w.avif)
                if (typeof w?.webp === "string") paths.push(w.webp)
            }
        }
    }
    return paths
        .map(p => String(p).split("/").pop())
        .filter(idStr => ObjectId.isValid(idStr))
}

async function deletarImagensGridFS(itens) {
    const bucket = getBucket()
    await Promise.allSettled((itens || []).flatMap(objetoIdsDeImagem).map(async (idStr) => {
        try {
            await bucket.delete(new ObjectId(idStr))
        } catch {
            // arquivo já não existe no GridFS — ignora
        }
    }))
}

/* ==================================================
   CLONAR PLANTA (retorna cópia dos dados sem _id e images)
================================================== */
plantRoutes.route("/plant/:id/clone").get(authenticateToken, authorizeRoles("ADM"), asyncHandler(async function (req, res) {
    const db_connect = dbo.getDb()
    const id = req.params.id
    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: "ID inválido" })
    }
    const result = await db_connect.collection("plants").findOne({ _id: new ObjectId(id) })
    if (!result) {
        return res.status(404).json({ message: `Planta com id ${id} não encontrada` })
    }
    // Remove _id, imagesPath, imagePath e imagesMeta para criar uma cópia limpa
    const { _id, imagesPath, imagePath, imagesMeta, ...cloneData } = result
    res.status(200).json(cloneData)
}))

/* ==================================================
   LISTAR PLANTAS (com filtros opcionais)
   Projeção enxuta: só os campos usados pelo catálogo/cards.
   Os detalhes completos vêm do GET /plant/:id.
================================================== */
const LIST_PROJECTION = {
    _id: 1, name: 1, scientificName: 1, simpleDescription: 1,
    imagesPath: 1, imagePath: 1, imagesMeta: 1,
    type: 1, light: 1, height: 1, flowercolor: 1, dificulty: 1,
    toxicity: 1, origin: 1,
    Family: 1, Genero: 1, Especie: 1
}

plantRoutes.route("/plant").get(asyncHandler(async function (req, res) {
    const db_connect = dbo.getDb()
    const { origin, flowercolor, light, water, soil, toxicity, dificulty, type, height, search } = req.query
    const filter = {}
    if (origin) filter.origin = origin
    if (flowercolor) filter.flowercolor = flowercolor
    if (light) filter.light = light
    if (water) filter.water = water
    if (soil) filter.soil = soil
    if (toxicity) filter.toxicity = toxicity
    if (dificulty) filter.dificulty = dificulty
    if (type) filter.type = type
    if (height) filter.height = height
    if (search) {
        const safeRegex = searchRegex(search)
        filter.$or = [
            { name: safeRegex },
            { scientificName: safeRegex }
        ]
    }

    const result = await paginateFind(
        db_connect.collection("plants"), filter, LIST_PROJECTION, req.query,
        { defaultLimit: 24, maxLimit: 100, sort: { name: 1, _id: 1 } }
    )
    res.status(200).json(result)
}))

/* ==================================================
   PLANTA EM DESTAQUE para a página inicial.
   - Padrão: amostra aleatória (`$sample`).
   - ?recent=1: as mais recentes por _id.
   - ?qtd=N: quantidade (1 a 12, padrão 6).
   Declarada ANTES de /plant/:id para não casar com o ":id".
================================================== */
plantRoutes.route("/plant/featured").get(asyncHandler(async function (req, res) {
    const db_connect = dbo.getDb()
    const qtd = Math.min(Math.max(parseInt(req.query.qtd, 10) || 6, 1), 12)

    let result
    if (req.query.recent) {
        result = await db_connect.collection("plants")
            .find({}, { projection: LIST_PROJECTION, sort: { _id: -1 }, limit: qtd })
            .toArray()
    } else {
        result = await db_connect.collection("plants")
            .aggregate([
                { $sample: { size: qtd } },
                { $project: LIST_PROJECTION },
            ])
            .toArray()
    }
    res.status(200).json(result)
}))

/* ==================================================
   SUGESTÃO DE DISTRIBUIÇÃO PELO GBIF
================================================== */
const TDWG_PAISES = require("../data/tdwg-paises.json")

const GBIF_API = "https://api.gbif.org/v1"
const GBIF_FONTE = "GBIF – World Checklist of Vascular Plants (WCVP)"
const GBIF_TIMEOUT_MS = 8000
const GBIF_CONFIANCA_MINIMA = 95
const GBIF_CACHE_TTL_MS = 60 * 60 * 1000
const GBIF_CACHE_MAXIMO = 200
const GBIF_MAX_PAGINAS = 5
const GBIF_LIMITE_PAGINA = 1000
const gbifTaxonomiaCache = new Map()

// Cache em memória: a mesma espécie costuma ser consultada várias vezes
// enquanto o administrador revisa a ficha.
const gbifCache = new Map()

async function gbifGet(caminho) {
    const resposta = await axios.get(`${GBIF_API}${caminho}`, {
        timeout: GBIF_TIMEOUT_MS,
        headers: { "User-Agent": "Phytografia (TCC; https://tcc-phyto.onrender.com)" },
    })
    return resposta.data
}

// O GBIF identifica as regiões da WCVP como "TDWG:XXX".
function codigoTdwg(registro) {
    const local = typeof registro.locationId === "string" ? registro.locationId.trim() : ""
    const encontrado = /^TDWG:([A-Za-z]{3})$/.exec(local)
    return encontrado ? encontrado[1].toUpperCase() : null
}

async function distribuicoesGbif(chave) {
    const registros = []
    let offset = 0
    for (let pagina = 0; pagina < GBIF_MAX_PAGINAS; pagina++) {
        const dados = await gbifGet(`/species/${chave}/distributions?limit=${GBIF_LIMITE_PAGINA}&offset=${offset}`)
        const resultados = Array.isArray(dados.results) ? dados.results : []
        registros.push(...resultados)
        if (dados.endOfRecords !== false || resultados.length === 0) break
        offset += resultados.length
    }
    return registros
}

// Regra: só registros da WCVP (World Checklist of Vascular Plants).
// Sem establishmentMeans = nativa; "INTRODUCED" = cultivada/introduzida.
function classificacaoGbif(registros) {
    const nativa = new Set()
    const cultivada = new Set()
    let totalRegistros = 0
    let ignoradas = 0

    for (const registro of registros) {
        if (!String(registro.source || "").includes("World Checklist of Vascular Plants")) continue
        totalRegistros++
        const codigo = codigoTdwg(registro)
        const pais = codigo ? TDWG_PAISES[codigo] : null
        if (!pais) {
            ignoradas++
            continue
        }
        if (String(registro.establishmentMeans || "").toUpperCase() === "INTRODUCED") {
            cultivada.add(pais)
        } else {
            nativa.add(pais)
        }
    }

    // Nativa vence quando o mesmo país aparece nas duas categorias.
    return {
        nativa: [...nativa].sort(),
        cultivada: [...cultivada].filter(pais => !nativa.has(pais)).sort(),
        totalRegistros,
        ignoradas,
    }
}

plantRoutes.route("/plant/sugerir-distribuicao").get(authenticateToken, authorizeRoles("ADM"), asyncHandler(async function (req, res) {
    const nome = String(req.query.nome || "").trim()
    if (!nome) {
        return res.status(400).json({
            ok: false,
            motivo: "nome-obrigatorio",
            message: "Informe o nome científico para consultar o GBIF.",
        })
    }
    if (nome.length > 120) {
        return res.status(400).json({
            ok: false,
            motivo: "nome-longo",
            message: "O nome científico deve ter no máximo 120 caracteres.",
        })
    }

    const chaveCache = nome.toLowerCase()
    const emCache = gbifCache.get(chaveCache)
    if (emCache && emCache.expira > Date.now()) {
        return res.status(200).json(emCache.valor)
    }

    try {
        const correspondencia = await gbifGet(`/species/match?name=${encodeURIComponent(nome)}`)
        const confianca = Number(correspondencia && correspondencia.confidence) || 0

        if (!correspondencia || correspondencia.matchType === "NONE" || !correspondencia.usageKey) {
            return res.status(422).json({
                ok: false,
                motivo: "nao-encontrado",
                message: "Espécie não encontrada no GBIF. Confira a grafia do nome científico.",
            })
        }
        if (confianca < GBIF_CONFIANCA_MINIMA) {
            return res.status(422).json({
                ok: false,
                motivo: "baixa-confianca",
                message: `O GBIF encontrou uma correspondência fraca (${confianca}% de confiança) para "${nome}". Confira o nome científico.`,
            })
        }

        const chave = correspondencia.acceptedUsageKey || correspondencia.usageKey
        const registros = await distribuicoesGbif(chave)
        const { nativa, cultivada, totalRegistros, ignoradas } = classificacaoGbif(registros)

        const valor = {
            ok: true,
            cientifico: correspondencia.scientificName || nome,
            correspondencia: confianca,
            nativa,
            cultivada,
            fonte: GBIF_FONTE,
            totalRegistros,
            ignoradas,
        }

        gbifCache.set(chaveCache, { expira: Date.now() + GBIF_CACHE_TTL_MS, valor })
        if (gbifCache.size > GBIF_CACHE_MAXIMO) {
            gbifCache.delete(gbifCache.keys().next().value)
        }
        return res.status(200).json(valor)
    } catch (erro) {
        if (erro.code === "ECONNABORTED" || erro.code === "ETIMEDOUT") {
            return res.status(504).json({
                ok: false,
                motivo: "tempo-esgotado",
                message: "O GBIF demorou para responder. Tente novamente em instantes.",
            })
        }
        if (erro.response && erro.response.status === 404) {
            return res.status(422).json({
                ok: false,
                motivo: "nao-encontrado",
                message: "Espécie não encontrada no GBIF.",
            })
        }
        return res.status(502).json({
            ok: false,
            motivo: "gbif-indisponivel",
            message: "Não foi possível consultar o GBIF agora. Tente novamente.",
        })
    }
}))

plantRoutes.route("/plant/sugerir-taxonomia").get(authenticateToken, authorizeRoles("ADM"), asyncHandler(async function (req, res) {
    const genero = String(req.query.genero || "").trim()
    if (!genero) return res.status(400).json({ ok: false, message: "Informe o gênero botânico." })
    if (genero.length > 100 || /\s/.test(genero)) {
        return res.status(400).json({ ok: false, message: "Informe apenas um nome de gênero botânico." })
    }

    const chaveCache = genero.toLocaleLowerCase("pt-BR")
    const emCache = gbifTaxonomiaCache.get(chaveCache)
    if (emCache && emCache.expira > Date.now()) return res.status(200).json(emCache.valor)

    try {
        const taxon = await gbifGet(`/species/match?name=${encodeURIComponent(genero)}&rank=GENUS&kingdom=Plantae`)
        const confianca = Number(taxon && taxon.confidence) || 0
        if (!taxon || taxon.matchType === "NONE" || !taxon.usageKey || String(taxon.rank || "").toUpperCase() !== "GENUS" || confianca < GBIF_CONFIANCA_MINIMA) {
            return res.status(422).json({ ok: false, message: `Não encontrei uma correspondência confiável para o gênero "${genero}".` })
        }

        const valor = {
            ok: true,
            Filo: taxon.phylum || "",
            Classe: taxon.class || taxon.className || "",
            Ordem: taxon.order || "",
            Family: taxon.family || "",
            Genero: taxon.genus || taxon.canonicalName || genero,
            fonte: "GBIF — Backbone taxonômico",
            correspondencia: confianca,
        }
        gbifTaxonomiaCache.set(chaveCache, { expira: Date.now() + GBIF_CACHE_TTL_MS, valor })
        if (gbifTaxonomiaCache.size > GBIF_CACHE_MAXIMO) gbifTaxonomiaCache.delete(gbifTaxonomiaCache.keys().next().value)
        return res.status(200).json(valor)
    } catch (erro) {
        if (erro.code === "ECONNABORTED" || erro.code === "ETIMEDOUT") {
            return res.status(504).json({ ok: false, message: "O GBIF demorou para responder. Tente novamente em instantes." })
        }
        return res.status(502).json({ ok: false, message: "Não foi possível consultar a classificação taxonômica agora." })
    }
}))

/* ==================================================
   SUGESTÃO DE DISTRIBUIÇÃO PELA FLORA E FUNGA DO BRASIL
================================================== */
const FLORA_BRASIL_API = "https://servicos.jbrj.gov.br/v2/flora/taxon"
const FLORA_BRASIL_FONTE = "Flora e Funga do Brasil — Jardim Botânico do Rio de Janeiro"
const FLORA_BRASIL_TIMEOUT_MS = 10000
const floraBrasilCache = new Map()
const UFS_BRASIL = new Set(["AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"])

plantRoutes.route("/plant/sugerir-distribuicao/flora-brasil").get(authenticateToken, authorizeRoles("ADM"), asyncHandler(async function (req, res) {
    const nome = String(req.query.nome || "").trim()
    if (!nome) {
        return res.status(400).json({ ok: false, message: "Informe o nome científico para consultar a Flora e Funga do Brasil." })
    }
    if (nome.length > 120) {
        return res.status(400).json({ ok: false, message: "O nome científico deve ter no máximo 120 caracteres." })
    }

    const chaveCache = nome.toLocaleLowerCase("pt-BR")
    const emCache = floraBrasilCache.get(chaveCache)
    if (emCache && emCache.expira > Date.now()) return res.status(200).json(emCache.valor)

    try {
        const resposta = await axios.get(`${FLORA_BRASIL_API}/${encodeURIComponent(nome)}`, {
            timeout: FLORA_BRASIL_TIMEOUT_MS,
            headers: { "User-Agent": "Phytografia (TCC; https://tcc-phyto.onrender.com)" },
        })
        const resultados = Array.isArray(resposta.data) ? resposta.data : [resposta.data]
        const registro = resultados.find(item => item && item.taxon && item.taxon.scientificname)
        if (!registro) {
            return res.status(422).json({ ok: false, motivo: "nao-encontrado", message: "Espécie não encontrada na Flora e Funga do Brasil. Confira o nome científico." })
        }

        const distribuicoes = Array.isArray(registro.distribuition) ? registro.distribuition : []
        const nativa = distribuicoes.some(item => String(item.establishmentmeans || "").toLocaleUpperCase("pt-BR").includes("NATIVA"))
        const introduzida = distribuicoes.some(item => /INTRODUZ|NATURALIZ|CULTIVAD/i.test(String(item.establishmentmeans || "")))
        const estados = [...new Set(distribuicoes
            .map(item => String(item.locationid || "").toUpperCase().match(/^BR-([A-Z]{2})$/)?.[1])
            .filter(uf => uf && UFS_BRASIL.has(uf)))].sort()
        const dominios = [...new Set(distribuicoes.flatMap(item => {
            const valores = item.occurrenceremarks && item.occurrenceremarks.phytogeographicDomain
            return Array.isArray(valores) ? valores : []
        }).filter(Boolean))].sort()
        const endemica = distribuicoes.some(item => /END[ÊE]MICA/i.test(String(item.occurrenceremarks && item.occurrenceremarks.endemism || "")))
        const valor = {
            ok: true,
            cientifico: registro.taxon.scientificname,
            correspondencia: null,
            nativa: nativa ? ["BRA"] : [],
            cultivada: !nativa && introduzida ? ["BRA"] : [],
            estados,
            dominios,
            endemica,
            totalRegistros: distribuicoes.length,
            ignoradas: 0,
            fonte: FLORA_BRASIL_FONTE,
        }
        floraBrasilCache.set(chaveCache, { expira: Date.now() + 60 * 60 * 1000, valor })
        if (floraBrasilCache.size > 200) floraBrasilCache.delete(floraBrasilCache.keys().next().value)
        return res.status(200).json(valor)
    } catch (erro) {
        if (erro.code === "ECONNABORTED" || erro.code === "ETIMEDOUT") {
            return res.status(504).json({ ok: false, motivo: "tempo-esgotado", message: "A Flora e Funga do Brasil demorou para responder. Tente novamente." })
        }
        if (erro.response && erro.response.status === 404) {
            return res.status(422).json({ ok: false, motivo: "nao-encontrado", message: "Espécie não encontrada na Flora e Funga do Brasil." })
        }
        return res.status(502).json({ ok: false, motivo: "flora-brasil-indisponivel", message: "Não foi possível consultar a Flora e Funga do Brasil agora." })
    }
}))

/* ==================================================
   BUSCAR PLANTA POR ID
================================================== */
plantRoutes.route("/plant/:id").get(asyncHandler(async function (req, res) {
    const db_connect = dbo.getDb()
    const id = req.params.id
    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: "ID inválido" })
    }
    const result = await db_connect.collection("plants").findOne({ _id: new ObjectId(id) })
    if (!result) {
        return res.status(404).json({ message: `Planta com id ${id} não encontrada` })
    }
    res.status(200).json(result)
}))

/* ==================================================
   CRIAR PLANTA
================================================== */
plantRoutes.route("/plant/add").post(authenticateToken, authorizeRoles("ADM"), upload.fields([{ name: "images", maxCount: 5 }]), async function (req, res) {
    const db_connect = dbo.getDb()

    const files = req.files?.images || []
    let imagensSalvas = []
    try {
        // Fluxo de moderação: criar a planta a partir de uma sugestão "nova" em processo
        // conclui a sugestão automaticamente. Validado ANTES do insert para evitar planta órfã.
        let sugestaoId = null
        if (req.body.sugestaoId) {
            if (!ObjectId.isValid(req.body.sugestaoId)) {
                return res.status(400).json({ message: "ID de sugestão inválido." })
            }
            const sugestao = await db_connect.collection("suggestions").findOne({ _id: new ObjectId(req.body.sugestaoId) })
            if (!sugestao) {
                return res.status(404).json({ message: "Sugestão não encontrada." })
            }
            if (sugestao.tipo !== "nova") {
                return res.status(400).json({ message: "Apenas sugestões de nova planta podem ser criadas por este fluxo." })
            }
            if (sugestao.status !== "aprovada") {
                return res.status(409).json({ message: "A sugestão precisa estar em processo (aprovada) para criar a planta." })
            }
            if (sugestao.plantaCriadaId) {
                return res.status(409).json({ message: "A planta já foi publicada a partir desta sugestão." })
            }
            sugestaoId = new ObjectId(req.body.sugestaoId)
        }

        if (files.length > 0) {
            imagensSalvas = await salvarImagensGridFS(files)
        }
        const imagePaths = imagensSalvas.map(i => i.path)
        const imagesMeta = imagensSalvas
        const myobj = {
            ...plantaCorpo(req),

            imagesPath: imagePaths,
            imagePath: imagePaths[0] || "",
            imagesMeta
        }

        const result = await db_connect.collection("plants").insertOne(myobj)
        if (sugestaoId) {
            await db_connect.collection("suggestions").updateOne(
                { _id: sugestaoId },
                { $set: { status: "concluida", plantaCriadaId: result.insertedId, resolved: new Date() } }
            )
        }
        res.status(201).json({ result, imagesReceived: files.length, imagesPath: imagePaths })
    } catch (error) {
        if (imagensSalvas.length > 0) await deletarImagensGridFS(imagensSalvas)
        res.status(500).json({ message: error.message })
    }
})

/* ==================================================
   EDITAR PLANTA
================================================== */
plantRoutes.route("/plant/:id").put(authenticateToken, authorizeRoles("ADM"), upload.fields([{ name: "images", maxCount: 5 }]), asyncHandler(async function (req, res) {
    const db_connect = dbo.getDb()
    const id = req.params.id
    if (!ObjectId.isValid(id)) {
        return res.status(400).json({ message: "ID inválido" })
    }
    const myquery = { _id: new ObjectId(id) }

    const updateFields = plantaCorpo(req)

    const files = req.files?.images || []
    const mantidasPaths = [...new Set(
        [].concat(req.body.imagesPath || [])
            .filter(p => typeof p === "string" && p.startsWith("/uploads/") && p.length > 10)
    )]
    let docAtualSeguro = req.body.imagesMeta || []
    if (typeof docAtualSeguro === "string") {
        try { docAtualSeguro = JSON.parse(docAtualSeguro) || [] } catch { docAtualSeguro = [] }
    }
    const imagensManitdasMeta = (Array.isArray(docAtualSeguro) ? docAtualSeguro : [])
        .filter(m => m && (typeof m.path === "string" || typeof m.webpPath === "string") && mantidasPaths.includes(m.path || m.webpPath))
    let novasImages = []
    try {
        if (files.length > 0) {
            novasImages = await salvarImagensGridFS(files)
        }
        if (files.length > 0 || req.body.imagesPath !== undefined) {
            const novasPaths = novasImages.map(i => i.path)
            const imagensFinal = [...mantidasPaths, ...novasPaths]
            updateFields.imagesPath = imagensFinal
            updateFields.imagePath = imagensFinal[0] || ""
            updateFields.imagesMeta = [...imagensManitdasMeta, ...novasImages]
            const docAtual = await db_connect.collection("plants").findOne(myquery)
            const antigasPaths = docAtual?.imagesPath?.length > 0
                ? docAtual.imagesPath
                : (docAtual?.imagePath ? [docAtual.imagePath] : [])
            const antigasMetas = Array.isArray(docAtual?.imagesMeta) ? docAtual.imagesMeta : []
            const removidas = antigasPaths.filter(p => !imagensFinal.includes(p))
            // Deleta os objectIds (webp + avif) das imagens removidas, incluindo vias de metas antigas
            const metasRemovidas = antigasMetas.filter(m => m && removidas.includes(m.path || m.webpPath))
            await deletarImagensGridFS([...removidas, ...metasRemovidas])
        }
    } catch (error) {
        if (novasImages.length > 0) await deletarImagensGridFS(novasImages)
        throw error
    }

    const newvalues = { $set: updateFields }

    const result = await db_connect.collection("plants").updateOne(myquery, newvalues)
    if (result.matchedCount === 0) {
        return res.status(404).json({ message: `Planta com id ${id} não encontrada` })
    }
    res.status(200).json({ message: "Planta updated com sucesso", imagesReceived: files.length })
}))

/* ==================================================
   DELETAR PLANTA
================================================== */
plantRoutes.route("/plant/:id").delete(authenticateToken, authorizeRoles("ADM"), async function (req, res) {
    const db_connect = dbo.getDb()
    try {
        const id = req.params.id
        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ message: "ID inválido" })
        }
        const doc = await db_connect.collection("plants").findOne({ _id: new ObjectId(id) })
        if (!doc) {
            return res.status(404).json({ message: "Planta não encontrada" })
        }

        const imagens = doc.imagesPath?.length > 0
            ? doc.imagesPath
            : (doc.imagePath ? [doc.imagePath] : [])
        const metas = Array.isArray(doc.imagesMeta) ? doc.imagesMeta : []

        await db_connect.collection("plants").deleteOne({ _id: new ObjectId(id) })
        // Remove favoritos órfãos mantendo a contagem de favoritos fiel
        await db_connect.collection("favorites").deleteMany({ plantId: new ObjectId(id) }).catch(() => {})
        // Remove a planta de todas as coleções pessoais (userlist_items)
        await db_connect.collection("userlist_items").deleteMany({ plantId: new ObjectId(id) }).catch(() => {})
        await deletarImagensGridFS([...imagens, ...metas])
        res.status(200).json({ message: "Planta deletada com sucesso" })
    } catch (err) {
        res.status(500).json({ message: "Erro ao deletar planta" })
    }
})

/* ==================================================
   ROTAS DINÂMICAS PAGINADAS PARA TRATAR AS SELEÇÕES
================================================== */

// Carregar as opções do formulário numa única chamada reduz o número de
// requisições paralelas sem mudar o formato dos documentos armazenados.
plantRoutes.route("/collections/options").get(asyncHandler(async function (req, res) {
    const db_connect = dbo.getDb()
    const entries = await Promise.all(COLLECTIONS.map(async name => {
        const data = await db_connect.collection(name)
            .find({}, { projection: { _id: 1, name: 1 } })
            .sort({ name: 1, _id: 1 })
            .limit(100)
            .toArray()
        return [name, data]
    }))
    res.status(200).json(Object.fromEntries(entries))
}))

// Resolver apenas os valores usados por uma ficha, sem carregar os dicionários completos.
plantRoutes.route("/collections/resolve").post(asyncHandler(async function (req, res) {
    const requested = req.body && typeof req.body === "object" ? req.body : {}
    const entries = Object.entries(requested)
    if (entries.length > COLLECTIONS.length || entries.some(([name]) => !COLLECTIONS_SET.has(name))) {
        return res.status(400).json({ message: "Coleção inválida" })
    }

    const db_connect = dbo.getDb()
    const resolved = {}
    await Promise.all(entries.map(async ([name, rawId]) => {
        if (typeof rawId !== "string" || !rawId || rawId.length > 100) return
        const query = ObjectId.isValid(rawId) ? { _id: new ObjectId(rawId) } : { _id: rawId }
        const item = await db_connect.collection(name).findOne(query, { projection: { _id: 1, name: 1 } })
        if (item) resolved[name] = item
    }))
    res.status(200).json(resolved)
}))

// LISTAR ELEMENTOS DE UMA COLEÇÃO DINAMICAMENTE
plantRoutes.route("/collections/:name").get(asyncHandler(async function (req, res) {
    const colecaoAlvo = req.params.name
    if (!COLLECTIONS_SET.has(colecaoAlvo)) {
        return res.status(404).json({ message: "Coleção inválida" })
    }
    const db_connect = dbo.getDb()
    const result = await paginateFind(
        db_connect.collection(colecaoAlvo), {}, { _id: 1, name: 1 }, req.query,
        { defaultLimit: 100, maxLimit: 100, sort: { name: 1, _id: 1 } }
    )
    res.status(200).json(result)
}))

plantRoutes.route("/collections/:name/:id").get(asyncHandler(async function (req, res) {
    const { name, id } = req.params
    if (!COLLECTIONS_SET.has(name)) return res.status(404).json({ message: "Coleção inválida" })
    const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id }
    const item = await dbo.getDb().collection(name).findOne(query, { projection: { _id: 1, name: 1 } })
    if (!item) return res.status(404).json({ message: "Item não encontrado" })
    res.status(200).json(item)
}))

// ADICIONAR ELEMENTO EM UMA COLEÇÃO DINAMICAMENTE
plantRoutes.route("/collections/:name/add").post(authenticateToken, authorizeRoles("ADM"), async function (req, res) {
    const colecaoAlvo = req.params.name
    if (!COLLECTIONS_SET.has(colecaoAlvo)) {
        return res.status(404).json({ message: "Coleção inválida" })
    }
    const db_connect = dbo.getDb()
    const novoItem = { name: req.body.name }
    try {
        const result = await db_connect.collection(colecaoAlvo).insertOne(novoItem)
        res.status(201).json({ _id: result.insertedId, name: req.body.name })
    } catch (error) {
        res.status(500).json({ message: `Erro ao salvar em ${colecaoAlvo}: ` + error.message })
    }
})

// DELETAR ELEMENTO DE UMA COLEÇÃO DINAMICAMENTE
plantRoutes.route("/collections/:name/:id").delete(authenticateToken, authorizeRoles("ADM"), async function (req, res) {
    const colecaoAlvo = req.params.name
    if (!COLLECTIONS_SET.has(colecaoAlvo)) {
        return res.status(404).json({ message: "Coleção inválida" })
    }
    const db_connect = dbo.getDb()
    const id = req.params.id

    try {
        let filtro = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id }
        let result = await db_connect.collection(colecaoAlvo).deleteOne(filtro)

        if (result.deletedCount === 0 && ObjectId.isValid(id)) {
            result = await db_connect.collection(colecaoAlvo).deleteOne({ _id: id })
        }

        if (result.deletedCount === 0) {
            return res.status(404).json({ message: "Item não encontrado." })
        }

        res.status(200).json({ message: "Item deletado com sucesso!" })
    } catch (error) {
        res.status(500).json({ message: `Erro ao deletar de ${colecaoAlvo}: ` + error.message })
    }
})

module.exports = plantRoutes
