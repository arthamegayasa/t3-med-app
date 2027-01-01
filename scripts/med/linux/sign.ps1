# The release key stays in the current NAM user's Windows CNG key store.
[CmdletBinding(DefaultParameterSetName='Sign')]
param(
    [Parameter(Mandatory,ParameterSetName='Create')][switch]$CreateKey,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$Version,
    [Parameter(Mandatory,ParameterSetName='Sign')][long]$Size,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$Sha256,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$Installer,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$OutputFile
)
$ErrorActionPreference='Stop'
function ConvertTo-MedHex([byte[]]$Bytes) {
    [BitConverter]::ToString($Bytes).Replace('-','').ToLowerInvariant()
}
$name='T3Med.Linux.Release.v1'
if ($CreateKey) {
    if ([Security.Cryptography.CngKey]::Exists($name)) {throw 'Signing key already exists.'}
    $parameters=[Security.Cryptography.CngKeyCreationParameters]::new()
    $parameters.ExportPolicy=[Security.Cryptography.CngExportPolicies]::None
    $parameters.KeyUsage=[Security.Cryptography.CngKeyUsages]::Signing
    $key=[Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::ECDsaP256,$name,$parameters)
} else {
    $key=[Security.Cryptography.CngKey]::Open($name)
}
try {
    $point=$key.Export([Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $public='04'+(ConvertTo-MedHex $point[8..71])
    if ($CreateKey) {return $public}
    if ($Version -cnotmatch '^20[0-9]{2}\.(?:[1-9]|1[0-2])\.[1-9][0-9]{0,4}$' -or
        $Size -lt 1 -or $Size -gt 1GB -or $Sha256 -cnotmatch '^[0-9a-f]{64}$') {throw 'Invalid release parameters.'}
    if (!(Get-Content -LiteralPath $Installer -Encoding utf8).Contains(('PUBLIC_KEY = "'+$public+'"'))) {
        throw 'Installer does not pin this signing key.'
    }
    $digest=(Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
    $message="T3 Med Linux x64`n$Version`n$Size`n$Sha256`n$digest`n"
    $signer=[Security.Cryptography.ECDsaCng]::new($key)
    try {
        $signer.HashAlgorithm=[Security.Cryptography.CngAlgorithm]::Sha256
        $sig=ConvertTo-MedHex ($signer.SignData([Text.Encoding]::ASCII.GetBytes($message)))
    } finally {$signer.Dispose()}
    $record=[ordered]@{version=$Version;size=$Size;sha256=$Sha256;installer=$digest;signature=$sig}
    $bytes=[Text.Encoding]::ASCII.GetBytes(($record|ConvertTo-Json -Compress)+"`n")
    $stream=[IO.File]::Open($OutputFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write)
    try {$stream.Write($bytes,0,$bytes.Length)} finally {$stream.Dispose()}
} finally {$key.Dispose()}
