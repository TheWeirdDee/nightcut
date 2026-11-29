# Generates the approved narration takes as real WAV audio using the installed
# Windows speech engine. Original audio, no third-party media rights involved.
# Two takes are produced on purpose: take_a is the approved line, take_b is a
# known-incorrect alternative that the repair scenario must detect.
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Speech

$outDir = Join-Path $PSScriptRoot '..\examples\sample-project\audio'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$takes = @(
  @{ Name = 'take_a_opening';  Text = 'Nightcut keeps every finished scene when a render is interrupted.' },
  @{ Name = 'take_b_repair';   Text = 'AssemblyAI ignores the narration and delivers the file anyway.' },
  @{ Name = 'take_a_repair';   Text = 'Nightcut checks every spoken line against your approved script.' },
  @{ Name = 'take_a_delivery'; Text = 'Then the checked export, captions and verification report arrive.' }
)

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.Rate = -1

foreach ($take in $takes) {
  $path = Join-Path $outDir ($take.Name + '.wav')
  $synth.SetOutputToWaveFile($path)
  $synth.Speak($take.Text)
  $synth.SetOutputToNull()
  Write-Output ("wrote {0}" -f $path)
}

$synth.Dispose()
Write-Output ("voice: " + (New-Object System.Speech.Synthesis.SpeechSynthesizer).Voice.Name)
