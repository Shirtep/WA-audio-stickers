# Importar vídeos en Brave para Windows

El botón **YouTube o MP4** abre un diálogo de Brave en las pestañas de vídeo. La descarga se realiza en el PC mediante un programa local de mensajería nativa. El navegador recibe un archivo y lo abre en el recortador. El enlace se envía al proveedor del vídeo y el archivo se comparte con la página de WhatsApp Web para editarlo. Usa material que tengas permiso para descargar.

## Instalación

Con Python, yt-dlp con yt-dlp-ejs, Node.js y FFmpeg disponibles en PATH, ejecuta desde esta carpeta en PowerShell `./install.ps1 -ExtensionId ID`, sustituyendo ID por el identificador de la extensión descomprimida en `brave://extensions`. Recarga la extensión y WhatsApp Web. Repite la instalación si cambias la ubicación de la extensión, Python o las herramientas, o actualizas video.py.

El instalador copia el programa a `%LOCALAPPDATA%\WAASVideo` y registra `local.waas.video` en la clave de mensajería de Chromium que consulta Brave, bajo `HKCU\Software\Google\Chrome\NativeMessagingHosts`. Solo se autoriza el ID configurado. Para quitarlo, elimina esa subclave local.waas.video y la carpeta WAASVideo.

## Límites

- YouTube público, sin cookies ni cuentas. Se descarga el vídeo individual completo con sonido hasta 720p. Se ignoran las listas y el instante del enlace. Algunos vídeos pueden exigir identificación o no tener pistas compatibles.
- MP4 directo por HTTP o HTTPS, en puertos estándar, sin credenciales. Se comprueba cada redirección. El códec debe ser compatible con Brave.
- Máximo de 128 MiB por archivo final. Los archivos temporales se eliminan al terminar normalmente.
- Para comparar el suavizado o la reducción de colores, pulsa **Calcular opciones** tras cada cambio y compara la misma casilla de resolución y FPS. La cuantización limita los colores antes de la compresión WebP con pérdida.
