Add-Type -AssemblyName System.Drawing

function New-SamplePng {
  param(
    [string]$Path,
    [array]$Lines
  )
  $bmp = New-Object System.Drawing.Bitmap(1600, 520)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::White)
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
  $font = New-Object System.Drawing.Font("Segoe UI", 54)
  $brush = [System.Drawing.Brushes]::Black
  $y = 50
  foreach ($line in $Lines) {
    $fontName = "Segoe UI"
    if ($line.FontName) { $fontName = $line.FontName }
    $lineFont = New-Object System.Drawing.Font($fontName, 54)
    $sf = New-Object System.Drawing.StringFormat
    if ($line.Rtl) {
      $sf.Alignment = [System.Drawing.StringAlignment]::Far
      $x = 1560
    } else {
      $sf.Alignment = [System.Drawing.StringAlignment]::Near
      $x = 40
    }
    $g.DrawString($line.Text, $lineFont, $brush, $x, $y, $sf)
    $lineFont.Dispose()
    $sf.Dispose()
    $y += 120
  }
  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose(); $font.Dispose()
  Write-Output "wrote $Path"
}

$dir = $PSScriptRoot

New-SamplePng -Path "$dir\english.png" -Lines @(
  @{ Text = "Hello DocuCore"; Rtl = $false },
  @{ Text = "Multilingual OCR Service"; Rtl = $false },
  @{ Text = "English Arabic French"; Rtl = $false }
)

New-SamplePng -Path "$dir\french.png" -Lines @(
  @{ Text = "Bonjour tout le monde"; Rtl = $false },
  @{ Text = "Le café français coûte"; Rtl = $false },
  @{ Text = "très cher à Noël"; Rtl = $false }
)

New-SamplePng -Path "$dir\arabic.png" -Lines @(
  @{ Text = "المستند العربي"; Rtl = $true; FontName = "Tahoma" },
  @{ Text = "نص مهم للاختبار والتحقق"; Rtl = $true; FontName = "Tahoma" }
)

New-SamplePng -Path "$dir\mixed-en-ar.png" -Lines @(
  @{ Text = "Hello DocuCore"; Rtl = $false },
  @{ Text = "المستند العربي"; Rtl = $true; FontName = "Tahoma" },
  @{ Text = "English and Arabic together"; Rtl = $false }
)
