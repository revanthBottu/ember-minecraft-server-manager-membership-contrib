Add-Type -AssemblyName System.Drawing
$taskSize = 512
$taskBitmap = [System.Drawing.Bitmap]::new($taskSize, $taskSize)
$taskGraphics = [System.Drawing.Graphics]::FromImage($taskBitmap)
$taskGraphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$taskGraphics.Clear([System.Drawing.Color]::Transparent)
$taskBackground = [System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml('#1a211e'))
$taskAccent = [System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml('#f58c6a'))
$taskCenter = [System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml('#f7c695'))
$taskRounded = [System.Drawing.Drawing2D.GraphicsPath]::new()
$taskRounded.AddArc(20,20,160,160,180,90)
$taskRounded.AddArc(332,20,160,160,270,90)
$taskRounded.AddArc(332,332,160,160,0,90)
$taskRounded.AddArc(20,332,160,160,90,90)
$taskRounded.CloseFigure()
$taskGraphics.FillPath($taskBackground,$taskRounded)
$taskFlame = [System.Drawing.Drawing2D.GraphicsPath]::new()
$taskFlame.StartFigure()
$taskFlame.AddBezier(273,84,281,170,367,173,367,281)
$taskFlame.AddBezier(367,281,367,365,308,409,251,409)
$taskFlame.AddBezier(251,409,178,409,136,359,140,299)
$taskFlame.AddBezier(140,299,141,249,175,222,182,182)
$taskFlame.AddBezier(182,182,215,204,218,229,211,249)
$taskFlame.AddBezier(211,249,262,206,221,156,273,84)
$taskFlame.CloseFigure()
$taskGraphics.FillPath($taskAccent,$taskFlame)
$taskInner = [System.Drawing.Drawing2D.GraphicsPath]::new()
$taskInner.StartFigure()
$taskInner.AddBezier(269,248,268,292,306,296,306,335)
$taskInner.AddBezier(306,335,306,369,282,390,254,390)
$taskInner.AddBezier(254,390,220,390,202,367,208,342)
$taskInner.AddBezier(208,342,213,321,240,300,239,281)
$taskInner.AddBezier(239,281,250,290,252,300,251,310)
$taskInner.AddBezier(251,310,269,292,255,273,269,248)
$taskInner.CloseFigure()
$taskGraphics.FillPath($taskCenter,$taskInner)
$taskBitmap.Save((Join-Path $PWD 'assets/icon.png'),[System.Drawing.Imaging.ImageFormat]::Png)
$taskSizes = @(16,24,32,48,64,128,256)
$taskImages = @()
foreach ($taskDimension in $taskSizes) {
  $taskSmall = [System.Drawing.Bitmap]::new($taskDimension,$taskDimension)
  $taskSmallGraphics = [System.Drawing.Graphics]::FromImage($taskSmall)
  $taskSmallGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $taskSmallGraphics.DrawImage($taskBitmap,0,0,$taskDimension,$taskDimension)
  $taskBuffer = [System.IO.MemoryStream]::new()
  $taskSmall.Save($taskBuffer,[System.Drawing.Imaging.ImageFormat]::Png)
  $taskImages += ,$taskBuffer.ToArray()
  $taskSmallGraphics.Dispose(); $taskSmall.Dispose(); $taskBuffer.Dispose()
}
$taskStream = [System.IO.File]::Create((Join-Path $PWD 'assets/icon.ico'))
$taskWriter = [System.IO.BinaryWriter]::new($taskStream)
$taskWriter.Write([uint16]0); $taskWriter.Write([uint16]1); $taskWriter.Write([uint16]$taskSizes.Length)
$taskOffset = 6 + 16 * $taskSizes.Length
for ($taskIndex=0; $taskIndex -lt $taskSizes.Length; $taskIndex++) {
  $taskDimension = $taskSizes[$taskIndex]
  $taskWriter.Write([byte]($taskDimension % 256)); $taskWriter.Write([byte]($taskDimension % 256))
  $taskWriter.Write([byte]0); $taskWriter.Write([byte]0); $taskWriter.Write([uint16]1); $taskWriter.Write([uint16]32)
  $taskWriter.Write([uint32]$taskImages[$taskIndex].Length); $taskWriter.Write([uint32]$taskOffset)
  $taskOffset += $taskImages[$taskIndex].Length
}
foreach ($taskImage in $taskImages) { $taskWriter.Write([byte[]]$taskImage) }
$taskWriter.Dispose(); $taskStream.Dispose(); $taskGraphics.Dispose(); $taskBitmap.Dispose()
Write-Output 'Generated Ember application icon in PNG and multi-resolution ICO formats.'
