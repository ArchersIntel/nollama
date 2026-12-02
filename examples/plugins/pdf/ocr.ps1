# Windows' built-in OCR (Windows.Media.Ocr) for scanned PDF pages. No download needed.
# Usage: powershell -File ocr.ps1 <image> [<image> ...]
# Prints one JSON object: { "lang": "en-US", "max": 10000, "results": [ [ {t, x, y, w, h}, ... ], ... ] }
# with one list of text lines (pixel boxes) per image, in the same order as the arguments.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-Op($op, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $null = $task.Wait(-1)
  $task.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { throw 'Windows OCR is not available for your display language. Add an OCR language pack in Settings > Time & language > Language.' }

# A List keeps one entry per image (a plain pipeline would flatten a single image's lines).
$results = New-Object System.Collections.Generic.List[object]
foreach ($path in $args) {
  $file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $ocr = Wait-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $lines = @(foreach ($line in $ocr.Lines) {
      $r = $line.Words | ForEach-Object { $_.BoundingRect }
      $x0 = ($r | Measure-Object -Property X -Minimum).Minimum
      $y0 = ($r | Measure-Object -Property Y -Minimum).Minimum
      $x1 = ($r | ForEach-Object { $_.X + $_.Width } | Measure-Object -Maximum).Maximum
      $y1 = ($r | ForEach-Object { $_.Y + $_.Height } | Measure-Object -Maximum).Maximum
      # OCR can return control characters (e.g. a bell) in misread text; PowerShell 5.1 would put them into
      # the JSON unescaped, which breaks parsing. Drop them.
      [pscustomobject]@{ t = ($line.Text -replace '[\x00-\x1F\x7F]', ''); x = $x0; y = $y0; w = $x1 - $x0; h = $y1 - $y0 }
    })
    $results.Add(@($lines))
  } finally { $stream.Dispose() }
}
[pscustomobject]@{ lang = $engine.RecognizerLanguage.LanguageTag; max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension; results = $results.ToArray() } | ConvertTo-Json -Depth 5 -Compress
