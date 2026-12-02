$ErrorActionPreference = "SilentlyContinue"

$services = @(
    @{ Name = "OmniRoute";         Url = "http://127.0.0.1:20128" },
    @{ Name = "AIStudio2API";      Url = "http://127.0.0.1:2048/v1/models" },
    @{ Name = "gemini-web2api-go"; Url = "http://127.0.0.1:8083/v1/models" }
)

$results = foreach ($svc in $services) {
    $status = "OFFLINE"
    $httpCode = "-"
    $detail = ""
    try {
        $resp = Invoke-WebRequest -Uri $svc.Url -Method GET -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
        $status = "ONLINE"
        $httpCode = [int]$resp.StatusCode
        $detail = "OK"
    } catch {
        $ex = $_.Exception
        if ($ex.Response -and $ex.Response.StatusCode) {
            $status = "ONLINE"
            $httpCode = [int]$ex.Response.StatusCode
            $detail = $ex.Response.StatusDescription
        } else {
            $detail = ($ex.Message -split "`r?`n")[0]
        }
    }
    [PSCustomObject]@{
        Service  = $svc.Name
        Endpoint = $svc.Url
        Status   = $status
        HTTP     = $httpCode
        Detail   = $detail
    }
}

$results | Format-Table -AutoSize
