import React, { useEffect, useRef, useState } from "react"

const MODEL_URL = process.env.REACT_APP_TEACHABLE_MACHINE_MODEL_URL || `${process.env.PUBLIC_URL || ""}/my_model/`
const TFJS_URL = "https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@latest/dist/tf.min.js"
const TM_IMAGE_URL = "https://cdn.jsdelivr.net/npm/@teachablemachine/image@latest/dist/teachablemachine-image.min.js"

function loadScript(src, marker) {
    if (window[marker]) return Promise.resolve()
    return new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[src="${src}"]`)
        if (existing) {
            existing.addEventListener("load", resolve, { once: true })
            existing.addEventListener("error", reject, { once: true })
            return
        }
        const script = document.createElement("script")
        script.src = src
        script.async = true
        script.onload = resolve
        script.onerror = () => reject(new Error("Não foi possível carregar a biblioteca de reconhecimento."))
        document.head.appendChild(script)
    })
}

export default function PlantScanner() {
    const [open, setOpen] = useState(false)
    const [loading, setLoading] = useState(false)
    const [cameraOn, setCameraOn] = useState(false)
    const [openingCamera, setOpeningCamera] = useState(false)
    const [predictions, setPredictions] = useState([])
    const [error, setError] = useState("")
    const videoRef = useRef(null)
    const streamRef = useRef(null)
    const modelRef = useRef(null)
    const imageRef = useRef(null)
    const fileRef = useRef(null)
    const cameraRequestRef = useRef(0)

    function stopCamera() {
        cameraRequestRef.current += 1
        const stream = streamRef.current
        streamRef.current = null
        stream?.getTracks().forEach(track => track.stop())
        if (videoRef.current) {
            videoRef.current.pause()
            videoRef.current.srcObject = null
        }
        setOpeningCamera(false)
        setCameraOn(false)
    }

    useEffect(() => () => {
        cameraRequestRef.current += 1
        streamRef.current?.getTracks().forEach(track => track.stop())
        streamRef.current = null
    }, [])

    useEffect(() => {
        if (!open) stopCamera()
    }, [open])

    useEffect(() => {
        if (!cameraOn || !videoRef.current || !streamRef.current) return
        videoRef.current.srcObject = streamRef.current
        videoRef.current.play().catch(() => setError("Não foi possível iniciar a prévia da câmera."))
    }, [cameraOn])

    async function getModel() {
        if (modelRef.current) return modelRef.current
        setLoading(true)
        setError("")
        try {
            await loadScript(TFJS_URL, "tf")
            await loadScript(TM_IMAGE_URL, "tmImage")
            modelRef.current = await window.tmImage.load(`${MODEL_URL}model.json`, `${MODEL_URL}metadata.json`)
            return modelRef.current
        } catch (err) {
            setError("Modelo não encontrado ou indisponível. Adicione os arquivos do Teachable Machine em client/public/my_model/.")
            throw err
        } finally {
            setLoading(false)
        }
    }

    async function classify(image) {
        setError("")
        setPredictions([])
        try {
            const model = await getModel()
            const result = await model.predict(image)
            setPredictions(result.sort((a, b) => b.probability - a.probability).slice(0, 4))
        } catch (err) {
            if (modelRef.current) setError("Não foi possível analisar a imagem. Verifique se ela é válida e tente novamente.")
        }
    }

    async function toggleCamera() {
        if (openingCamera) {
            stopCamera()
            return
        }
        if (cameraOn) {
            stopCamera()
            return
        }
        setError("")
        if (!navigator.mediaDevices?.getUserMedia) {
            setError("Este navegador não oferece acesso à câmera. Envie uma foto para continuar.")
            return
        }
        const requestId = ++cameraRequestRef.current
        setOpeningCamera(true)
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } })
            if (requestId !== cameraRequestRef.current) {
                stream.getTracks().forEach(track => track.stop())
                return
            }
            streamRef.current = stream
            setCameraOn(true)
            stream.getVideoTracks().forEach(track => {
                track.addEventListener("ended", () => {
                    if (streamRef.current === stream) stopCamera()
                }, { once: true })
            })
        } catch (err) {
            if (requestId !== cameraRequestRef.current) return
            if (err.name === "NotAllowedError") setError("Permita o acesso à câmera para escanear a planta.")
            else if (err.name === "NotFoundError") setError("Nenhuma câmera foi encontrada neste dispositivo.")
            else setError("Não foi possível abrir a câmera. Confira as permissões do navegador.")
        } finally {
            if (requestId === cameraRequestRef.current) setOpeningCamera(false)
        }
    }

    async function captureFrame() {
        if (videoRef.current) await classify(videoRef.current)
    }

    function handleFile(event) {
        const file = event.target.files?.[0]
        if (!file) return
        if (!file.type.startsWith("image/")) {
            setError("Selecione um arquivo de imagem.")
            return
        }
        const image = new Image()
        const imageUrl = URL.createObjectURL(file)
        image.onload = () => {
            imageRef.current = image
            URL.revokeObjectURL(imageUrl)
            classify(image)
        }
        image.onerror = () => {
            URL.revokeObjectURL(imageUrl)
            setError("Não foi possível abrir essa imagem.")
        }
        image.src = imageUrl
        event.target.value = ""
    }

    return (
        <section className="plant-scanner mb-3" aria-label="Identificação de plantas por imagem">
            <div className="plant-scanner__intro">
                <div>
                    <h2 className="plant-scanner__title">Identificar planta por imagem</h2>
                    <p className="plant-scanner__description">Use a câmera ou envie uma foto para consultar o modelo de reconhecimento.</p>
                </div>
                <button type="button" className="btn plant-scanner__toggle" onClick={() => setOpen(value => !value)} aria-expanded={open}>
                    <i className="fas fa-camera me-2" aria-hidden="true" />{open ? "Fechar" : "Abrir scanner"}
                </button>
            </div>
            {open && <div className="plant-scanner__body">
                <div className="plant-scanner__actions">
                    <button type="button" className="btn plant-scanner__action" onClick={toggleCamera} disabled={loading && !cameraOn && !openingCamera}>
                        <i className={`fas ${cameraOn || openingCamera ? "fa-stop" : "fa-video"} me-2`} aria-hidden="true" />{cameraOn ? "Desligar câmera" : openingCamera ? "Cancelar abertura" : "Abrir câmera"}
                    </button>
                    <button type="button" className="btn plant-scanner__action plant-scanner__action--secondary" onClick={() => fileRef.current?.click()} disabled={loading}>
                        <i className="fas fa-image me-2" aria-hidden="true" />Enviar foto
                    </button>
                    <input ref={fileRef} type="file" accept="image/*" className="visually-hidden" onChange={handleFile} aria-label="Selecionar foto da planta" />
                </div>
                {loading && <p className="plant-scanner__status" role="status">Carregando modelo...</p>}
                {cameraOn && <div className="plant-scanner__camera"><video ref={videoRef} playsInline muted /><button type="button" className="btn plant-scanner__toggle" onClick={captureFrame}>Capturar e identificar</button></div>}
                {error && <p className="plant-scanner__error" role="alert">{error}</p>}
                {predictions.length > 0 && <div className="plant-scanner__results" aria-live="polite">
                    <h3>Resultados do modelo</h3>
                    {predictions.map(item => <div className="plant-scanner__prediction" key={item.className}>
                        <span>{item.className} <a href={`/plantlist?search=${encodeURIComponent(item.className)}`}>Ver no catálogo</a></span><strong>{(item.probability * 100).toFixed(1)}%</strong>
                        <div className="plant-scanner__meter"><span style={{ width: `${Math.max(0, Math.min(100, item.probability * 100))}%` }} /></div>
                    </div>)}
                </div>}
            </div>}
        </section>
    )
}
