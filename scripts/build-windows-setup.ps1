param(
    [Parameter(Mandatory=$true)][string]$Compiler,
    [Parameter(Mandatory=$true)][string]$WebView2Installer,
    [string]$PayloadUrl,
    [string]$HostedSplitPlan,
    [switch]$ReuseMediaPacks
)
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$build=Get-Content -LiteralPath (Join-Path $root 'build-info.json') -Raw | ConvertFrom-Json
$compilerPath=(Resolve-Path -LiteralPath $Compiler).Path
$runtimePath=(Resolve-Path -LiteralPath $WebView2Installer).Path
$signature=Get-AuthenticodeSignature -LiteralPath $runtimePath
if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation'){
    throw 'The offline WebView2 installer must have a valid Microsoft signature.'
}
if($PayloadUrl -and $PayloadUrl -cnotmatch '^https://[a-zA-Z0-9.-]+(?:/[a-zA-Z0-9._~/-]*)?$'){
    throw 'Pass a stable HTTPS payload directory URL without a query string or fragment.'
}
$exe=Get-Item -LiteralPath (Join-Path $root 'src-tauri/target/release/holodori-desktop.exe')
if($exe.VersionInfo.ProductVersion -ne $build.version){throw "Build the Windows executable for $($build.version) first."}

$release=Join-Path $root 'release'
$output=Join-Path $release 'local-setup'
$staging=Join-Path $release ".setup-staging-$PID"
$previous=Join-Path $release ".setup-previous-$PID"
$payload=Join-Path $staging 'payload'
$setupName="Hololive-Dreams-Planner-$($build.version)-Windows-x64-Setup.exe"
$libraries=[ordered]@{
    Outfits=@('hololive-dist/assets/outfits','outfits.zip','^(?:index\.json|room-\d{5}\.webp|thumb-\d{5}-[a-z]+-\d{4}-\d{2}\.webp|\d{5}-[a-z]+-\d{4}-\d{2}\.(?:atlas-\d+\.webp|mesh\.gz|reaction-\d+\.gz))$')
    Animations=@('hololive-assets/animations','animations.zip','^\d{5}-\d-[a-z]+-\d{4}-\d{2}/(?:full-[01]|signature)\.webm$')
    Charts=@('hololive-dist/assets/chart-artwork','charts.zip','^(?:index\.json|m\d{4}_(?:easy|normal|hard|expert)\.png)$')
    Music=@('hololive-dist/assets/team-optimizer/soundtracks','music.zip','^(?:index\.json|m\d{4}\.ogg)$')
}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Write-ArchiveEntry($archive, $file, $name, $compression) {
    if($name -notmatch '^[a-zA-Z0-9._/-]+$' -or ($name.Split('/') -contains '..')){
        throw "Unexpected archive path: $name"
    }
    $entry=$archive.CreateEntry($name,$compression)
    # Identical content should retain its hash when a rebuild touches source timestamps.
    $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
    $inputFile=[IO.File]::OpenRead($file)
    try{
        $outputEntry=$entry.Open()
        try{$inputFile.CopyTo($outputEntry)}finally{$outputEntry.Dispose()}
    }finally{$inputFile.Dispose()}
}

function Write-MediaArchive($libraryRoot, $archivePath, $pattern) {
    $base=(Resolve-Path -LiteralPath $libraryRoot).Path
    $files=@(Get-ChildItem -LiteralPath $base -File -Recurse | Sort-Object FullName)
    if($files.Count -eq 0){throw "The media library is empty: $libraryRoot"}
    $archive=[IO.Compression.ZipFile]::Open($archivePath,[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach($file in $files){
            $name=$file.FullName.Substring($base.Length+1).Replace('\','/')
            if($name -notmatch $pattern){throw "Unexpected file in media library: $name"}
            Write-ArchiveEntry $archive $file.FullName $name ([IO.Compression.CompressionLevel]::NoCompression)
        }
    } finally {$archive.Dispose()}
}

function Write-CoreArchive($archivePath, $installedIndex) {
    $files=[ordered]@{
        'holodori-desktop.exe'=$exe.FullName
        'capture/holodori-account-reader.dll'=(Join-Path $root 'src-tauri/resources/capture/holodori-account-reader.dll')
        'README.md'=(Join-Path $root 'README.md')
        'THIRD_PARTY.md'=(Join-Path $root 'THIRD_PARTY.md')
    }
    $licenseDirectory=Join-Path $root 'licenses'
    foreach($name in $licenseNames){
        $files["licenses/$name"]=Join-Path $licenseDirectory $name
    }
    $installedRows=foreach($name in $files.Keys){'{0}|{1}' -f $name,(Get-FileHash -LiteralPath $files[$name]).Hash}
    $installedRows | Set-Content -LiteralPath $installedIndex -Encoding Ascii
    $archive=[IO.Compression.ZipFile]::Open($archivePath,[IO.Compression.ZipArchiveMode]::Create)
    try{
        foreach($name in $files.Keys){Write-ArchiveEntry $archive $files[$name] $name ([IO.Compression.CompressionLevel]::Fastest)}
    }finally{$archive.Dispose()}
}

function Remove-GeneratedDirectory($directory, $leaf) {
    if(!(Test-Path -LiteralPath $directory)){return}
    $resolved=(Resolve-Path -LiteralPath $directory).Path
    if((Split-Path -Parent $resolved) -ne $release -or (Split-Path -Leaf $resolved) -ne $leaf){
        throw "Unexpected generated directory: $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

$licenseNames=@('Holodori-Planner-MIT.txt','LINE-Seed-Sans-App.txt','npm-notices.txt','SIL-OFL-1.1.txt')
if(Compare-Object $licenseNames @(Get-ChildItem -LiteralPath (Join-Path $root 'licenses') -File -Recurse -Name)){
    throw 'Review the changed license file list before building Setup.'
}
if((Test-Path -LiteralPath $staging) -or (Test-Path -LiteralPath $previous)){throw 'Setup staging directory already exists.'}
if(Test-Path -LiteralPath $output){
    $existing=Get-Item -LiteralPath $output
    if(!$existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-Path -LiteralPath (Join-Path $output 'SHA256SUMS.txt') -PathType Leaf)){
        throw 'The existing local-setup folder is not a generated package.'
    }
}
if($ReuseMediaPacks){
    $prior=Get-Content -LiteralPath (Join-Path $output 'payload/media-packs.json') -Raw | ConvertFrom-Json
    if(!$PayloadUrl -or $prior.baseUrl -cne $PayloadUrl.TrimEnd('/')){throw 'Reusing media requires the same hosted feed.'}
}
[void](New-Item -ItemType Directory -Path $payload -Force)
try {
    $packRows=[Collections.Generic.List[object]]::new()
    $definitions=@(foreach($key in $libraries.Keys){
        $source,$name,$pattern=$libraries[$key]
        $media=Join-Path $payload $name
        if($ReuseMediaPacks){
            # A core-only update keeps the verified, immutable offline archives.
            # Link inside release/ so staging doesn't duplicate several GB.
            $id=[IO.Path]::GetFileNameWithoutExtension($name)
            $pack=@($prior.packs | Where-Object id -ceq $id)
            if($pack.Count -ne 1 -or $pack[0].sha256 -cnotmatch '^[a-f0-9]{64}$'){throw "Missing pack: $id"}
            $archive=Get-Item -LiteralPath (Join-Path $output "payload/$id-$($pack[0].sha256).zip")
            if($archive.Attributes -band [IO.FileAttributes]::ReparsePoint){throw "Unexpected linked pack: $id"}
            [void](New-Item -ItemType HardLink -Path $media -Target $archive.FullName)
        }else{
            Write-MediaArchive (Join-Path $root $source) $media $pattern
        }
        $bytes=(Get-Item -LiteralPath $media).Length
        if($bytes -ge 2GB){throw "The optional pack exceeds the release asset size limit: $name"}
        $hash=(Get-FileHash -LiteralPath $media).Hash.ToLowerInvariant()
        if($ReuseMediaPacks -and ($hash -cne $pack[0].sha256 -or $bytes -ne $pack[0].size)){throw "Unverified media pack: $id"}
        $packRows.Add([ordered]@{id=[IO.Path]::GetFileNameWithoutExtension($name);size=$bytes;sha256=$hash})
        if($PayloadUrl){Rename-Item -LiteralPath $media -NewName ($name -replace '\.zip$',"-$hash.zip")}
        '#define {0}Bytes {1}' -f $key,$bytes
        '#define {0}Hash "{1}"' -f $key,$hash
    })
    $runtime=Join-Path $payload 'WebView2RuntimeInstaller.exe'
    Copy-Item -LiteralPath $runtimePath -Destination $runtime
    $runtimeHash=(Get-FileHash -LiteralPath $runtime).Hash.ToLowerInvariant()
    $definitions += '#define WebView2Hash "{0}"' -f $runtimeHash
    if($PayloadUrl){Rename-Item -LiteralPath $runtime -NewName "WebView2RuntimeInstaller-$runtimeHash.exe"}
    if($PayloadUrl){$definitions += '#define PayloadUrl "{0}"' -f $PayloadUrl.TrimEnd('/')}
    $manifestPath=Join-Path $payload 'media-packs.json'
    $manifest=[ordered]@{schema=1;revision=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();
        baseUrl=$(if($PayloadUrl){$PayloadUrl.TrimEnd('/')}else{$null});packs=@($packRows.ToArray())}
    $manifest | ConvertTo-Json -Depth 4 -Compress | Set-Content -LiteralPath $manifestPath -Encoding Ascii
    if($PayloadUrl){
        $core=Join-Path $payload 'core.zip'
        $installedIndex=Join-Path $staging 'installed-core-index.txt'
        Write-CoreArchive $core $installedIndex
        $coreBytes=(Get-Item -LiteralPath $core).Length
        $coreHash=(Get-FileHash -LiteralPath $core).Hash.ToLowerInvariant()
        $coreArchive=Join-Path $payload "core-$coreHash.zip"
        Move-Item -LiteralPath $core -Destination $coreArchive
        $hostedIndex=Join-Path $staging 'hosted-payload-index.txt'
        $chunkArguments=@($payload,$manifestPath,$hostedIndex)
        $defaultPlan=Join-Path $PSScriptRoot 'media-feed-partitions.json'
        if(!$HostedSplitPlan -and (Test-Path -LiteralPath $defaultPlan)){$HostedSplitPlan=$defaultPlan}
        $partitions=if($HostedSplitPlan){(Resolve-Path -LiteralPath $HostedSplitPlan).Path}else{'-'}
        $chunkArguments+=@('-',$partitions,(Join-Path $staging 'hosted-core'))
        node (Join-Path $PSScriptRoot 'chunk-media-feed.mjs') @chunkArguments
        if($LASTEXITCODE -ne 0){throw 'Hosted media index generation failed.'}
        $maps=Join-Path $staging 'patch-maps'
        $patchMetadata=python (Join-Path $PSScriptRoot 'prepare-core-patch.py') $coreArchive $release $build.version (Join-Path $staging 'hosted-core') --maps $maps
        if($LASTEXITCODE -ne 0){throw 'Differential update generation or round-trip verification failed.'}
        $patches=@($patchMetadata | ConvertFrom-Json | ForEach-Object {$_} | Where-Object {$_.patch} | Sort-Object base -Unique)
        foreach($patch in $patches){
            Add-Content -LiteralPath $hostedIndex -Encoding Ascii -Value ('core-{0}.patch|patch-{1}.bin|{1}' -f $patch.base,$patch.patch)
        }
        $definitions += '#define HostedPayloadIndex "{0}"' -f $hostedIndex
    }
    $definitions += '#define MediaManifest "{0}"' -f $manifestPath
    $metadata=Join-Path $staging 'payload-metadata.iss'
    $definitions | Set-Content -LiteralPath $metadata -Encoding Ascii
    & $compilerPath '/Q' "/O$staging" "/DProjectRoot=$root" "/DAppVersion=$($build.version)" "/DPayloadMetadata=$metadata" (Join-Path $PSScriptRoot 'holodori-setup.iss')
    if($LASTEXITCODE -ne 0){throw 'Windows Setup compilation failed.'}
    if($PayloadUrl){
        $download=Join-Path $staging 'download'
        [void](New-Item -ItemType Directory -Path $download)
        Add-Content -LiteralPath $metadata -Encoding Ascii -Value @(
            ('#define CoreBytes {0}' -f $coreBytes), ('#define CoreHash "{0}"' -f $coreHash),
            ('#define InstalledCoreIndex "{0}"' -f $installedIndex)
        )
        if($patches.Count){
            Add-Content -LiteralPath $metadata -Encoding Ascii -Value ('#define PatchMaps "{0}"' -f $maps)
            $targets=@($patches.target | Sort-Object -Unique)
            if($targets.Count -ne 1){throw 'Differential updates must reconstruct the same verified core.'}
            Add-Content -LiteralPath $metadata -Encoding Ascii -Value ('#define PatchedCoreHash "{0}"' -f $targets[0])
        }
        & $compilerPath '/Q' "/O$download" "/DProjectRoot=$root" "/DAppVersion=$($build.version)" "/DPayloadMetadata=$metadata" (Join-Path $PSScriptRoot 'holodori-setup.iss')
        if($LASTEXITCODE -ne 0){throw 'Download Setup compilation failed.'}
        foreach($patch in $patches){
            Remove-Item -LiteralPath (Join-Path $maps "core-$($patch.base).patch.map")
        }
        [IO.Directory]::Delete($maps)
        if((Get-Item -LiteralPath (Join-Path $download $setupName)).Length -gt 32MB){
            throw 'The download Setup exceeds the installed updater size limit.'
        }
        Remove-Item -LiteralPath $coreArchive
    }
    Remove-Item -LiteralPath $metadata
    if($PayloadUrl){Remove-Item -LiteralPath $hostedIndex,$installedIndex}
    $checksums=Get-ChildItem -LiteralPath $staging -File -Recurse | Sort-Object FullName | ForEach-Object {
        '{0}  {1}' -f (Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant(),$_.FullName.Substring($staging.Length+1).Replace('\','/')
    }
    $checksums | Set-Content -LiteralPath (Join-Path $staging 'SHA256SUMS.txt') -Encoding Ascii
    if(Test-Path -LiteralPath $output){
        if((Resolve-Path -LiteralPath $output).Path -ne $output){throw 'Unexpected local Setup output path.'}
        Move-Item -LiteralPath $output -Destination $previous
    }
    try {
        if((Resolve-Path -LiteralPath $staging).Path -ne $staging){throw 'Unexpected Setup staging path.'}
        Move-Item -LiteralPath $staging -Destination $output
    } catch {
        if((Test-Path -LiteralPath $previous) -and !(Test-Path -LiteralPath $output)){
            if((Resolve-Path -LiteralPath $previous).Path -ne $previous){throw 'Unexpected previous Setup path.'}
            Move-Item -LiteralPath $previous -Destination $output
        }
        throw
    }
    Remove-GeneratedDirectory $previous ".setup-previous-$PID"
    Get-Item -LiteralPath (Join-Path $output $setupName) | Select-Object FullName,Length
} finally {
    Remove-GeneratedDirectory $staging ".setup-staging-$PID"
}
