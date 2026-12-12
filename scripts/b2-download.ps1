$ErrorActionPreference='Stop'
$root=New-Item -Force -ItemType Directory .tmp/b2
Add-Type -AssemblyName System.IO.Compression.FileSystem
foreach($symbol in 'BTCUSDT','ETHUSDT','SOLUSDT','XRPUSDT','BNBUSDT'){
 foreach($month in '2026-08','2026-09','2026-10','2026-11'){
 foreach($kind in 'fundingRate','klines','markPriceKlines'){
 $suffix=if($kind -eq 'fundingRate'){"$symbol/$symbol-fundingRate-$month.zip"}else{"$symbol/1m/$symbol-1m-$month.zip"}
 $url="https://data.binance.vision/data/futures/um/monthly/$kind/$suffix"
 $out=Join-Path $root "$symbol-$month-$kind"
 if(Test-Path "$out.csv"){continue}
 curl.exe --fail-early -fsS --retry 2 --max-time 40 "$url.CHECKSUM" -o "$out.sha" "$url" -o "$out.zip"
 if($LASTEXITCODE -ne 0 -or (Get-FileHash "$out.zip").Hash -ne (Get-Content "$out.sha").Split(' ')[0]){throw $url}
 $zip=[IO.Compression.ZipFile]::OpenRead("$out.zip")
 try {if($zip.Entries.Count -ne 1){throw $url}; [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.Entries[0],"$out.csv")} finally {$zip.Dispose()}
 }}}
(Get-ChildItem .tmp/b2/*.csv).Count
