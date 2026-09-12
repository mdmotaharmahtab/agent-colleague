[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$OutputDirectory,

    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')]
    [string]$BaseName = 'usefulnote-synthetic-setup'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$localRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot '.local'))
$candidate = if ([IO.Path]::IsPathRooted($OutputDirectory)) {
    $OutputDirectory
} else {
    Join-Path $projectRoot $OutputDirectory
}
$outputRoot = [IO.Path]::GetFullPath($candidate)
$localPrefix = $localRoot.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if (-not $outputRoot.StartsWith($localPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'OutputDirectory must be a child of the project .local directory.'
}

$wavPath = Join-Path $outputRoot "$BaseName.wav"
$referencePath = Join-Path $outputRoot "$BaseName.reference.txt"
$domainTermsPath = Join-Path $outputRoot "$BaseName.domain-terms.json"
$metadataPath = Join-Path $outputRoot "$BaseName.metadata.json"
foreach ($target in @($wavPath, $referencePath, $domainTermsPath, $metadataPath)) {
    if (Test-Path -LiteralPath $target) {
        throw "Refusing to overwrite existing fixture output: $target"
    }
}

$reference = @(
    'Hello, this is a UsefulNote transcription setup check.'
    'The project number is forty two.'
    'Correction: the project number is forty three.'
    'We will review photovoltaics after a short pause.'
    'The setup check is complete.'
) -join ' '
$domainTerms = @('UsefulNote', 'forty three', 'photovoltaics')

Add-Type -AssemblyName System.Speech
New-Item -ItemType Directory -Path $outputRoot -Force | Out-Null
$synthesizer = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
    $voice = $synthesizer.GetInstalledVoices() |
        Where-Object { $_.Enabled } |
        Sort-Object { $_.VoiceInfo.Name } |
        Select-Object -First 1
    if ($null -eq $voice) {
        throw 'No enabled Windows speech synthesis voice is installed.'
    }
    $synthesizer.SelectVoice($voice.VoiceInfo.Name)
    $synthesizer.Rate = 0
    $synthesizer.Volume = 100
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(
        16000,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
        [System.Speech.AudioFormat.AudioChannel]::Mono
    )
    $culture = [Security.SecurityElement]::Escape($voice.VoiceInfo.Culture.Name)
    $ssml = @"
<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="$culture">
  <s>Hello, this is a UsefulNote transcription setup check.</s>
  <break time="600ms" />
  <s>The project number is forty two.</s>
  <break time="350ms" />
  <s>Correction: the project number is forty three.</s>
  <break time="700ms" />
  <s>We will review photovoltaics after a short pause.</s>
  <break time="450ms" />
  <s>The setup check is complete.</s>
</speak>
"@
    $synthesizer.SetOutputToWaveFile($wavPath, $format)
    $synthesizer.SpeakSsml($ssml)
    $synthesizer.SetOutputToNull()

    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText($referencePath, "$reference`n", $utf8NoBom)
    [IO.File]::WriteAllText(
        $domainTermsPath,
        (($domainTerms | ConvertTo-Json) + "`n"),
        $utf8NoBom
    )
    $metadata = [ordered]@{
        schemaVersion = 1
        evidenceClass = 'synthetic_setup'
        sourceKind = 'synthetic'
        referenceTranscript = $reference
        domainTerms = $domainTerms
        audio = [ordered]@{
            encoding = 'pcm_s16le'
            sampleRate = 16000
            channels = 1
            bitsPerSample = 16
            voiceName = $voice.VoiceInfo.Name
            voiceCulture = $voice.VoiceInfo.Culture.Name
            wavSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $wavPath).Hash.ToLowerInvariant()
        }
        referenceSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $referencePath).Hash.ToLowerInvariant()
        domainTermsSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $domainTermsPath).Hash.ToLowerInvariant()
        claims = [ordered]@{
            syntheticSetupOnly = $true
            humanTalkingTested = $false
            googleMeetTested = $false
            microphoneTested = $false
            providerTested = $false
        }
    }
    [IO.File]::WriteAllText(
        $metadataPath,
        (($metadata | ConvertTo-Json -Depth 6) + "`n"),
        $utf8NoBom
    )
} finally {
    $synthesizer.Dispose()
}

[ordered]@{
    evidenceClass = 'synthetic_setup'
    wav = $wavPath
    reference = $referencePath
    domainTerms = $domainTermsPath
    metadata = $metadataPath
    warning = 'Synthetic setup evidence only; not human-talking, Meet, microphone, or provider-quality proof.'
} | ConvertTo-Json -Depth 3
