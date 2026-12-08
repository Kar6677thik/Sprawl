using Microsoft.AspNetCore.DataProtection;
using System.Net;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Options;
using Sprawl.Api.Auth;
using Sprawl.Api.Configuration;
using Sprawl.Api.Data;
using Sprawl.Api.Endpoints;
using Sprawl.Api.Events;
using Sprawl.Api.Services;
using Sprawl.Contracts;
using Sprawl.Domain;

var builder = WebApplication.CreateBuilder(args);
builder.Logging.ClearProviders();
builder.Logging.AddSimpleConsole(options => { options.SingleLine = true; options.TimestampFormat = "HH:mm:ss "; });

builder.Services.AddOptions<ApiOptions>().BindConfiguration(ApiOptions.SectionName).ValidateDataAnnotations().ValidateOnStart();
builder.Services.AddOptions<AuthOptions>().BindConfiguration(AuthOptions.SectionName).ValidateDataAnnotations().ValidateOnStart();
var apiSettings = builder.Configuration.GetSection(ApiOptions.SectionName).Get<ApiOptions>() ?? new();
var authSettings = builder.Configuration.GetSection(AuthOptions.SectionName).Get<AuthOptions>() ?? new();
ValidateSecurityConfiguration(apiSettings, authSettings, builder.Environment);

builder.Services.ConfigureHttpJsonOptions(options => SprawlJson.Configure(options.SerializerOptions));
// Malformed bodies throw so ProblemMiddleware answers with a problem+json body in every environment.
builder.Services.Configure<Microsoft.AspNetCore.Routing.RouteHandlerOptions>(options => options.ThrowOnBadRequest = true);
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<IIdGenerator>(RandomIdGenerator.Instance);
builder.Services.AddSingleton<Database>();
builder.Services.AddSingleton<CanvasStore>();
builder.Services.AddSingleton<ReviewStore>();
builder.Services.AddSingleton<ShareStore>();
builder.Services.AddSingleton<Sprawl.Api.Endpoints.LiveHub>();
builder.Services.AddSingleton<CrossLinks>();
builder.Services.AddSingleton<CanvasWriter>();
builder.Services.AddSingleton<CanvasEventHub>();
builder.Services.AddSingleton<Listeners>();
builder.Services.AddSingleton<DeviceTokens>();
builder.Services.AddSingleton<OwnerCredentials>();
builder.Services.AddSingleton<OwnerSecondFactor>();
builder.Services.AddSingleton<LoginThrottle>();
builder.Services.AddHostedService<SampleSeeder>();
builder.Services.AddHostedService<TrashPurger>();
builder.Services.AddSingleton<SnapshotBackup>();
builder.Services.AddHostedService(services => services.GetRequiredService<SnapshotBackup>());

// Cookie keys live only in memory: a restart signs the owner out (by design), and no key ever touches a disk.
builder.Services.AddDataProtection().SetApplicationName("sprawl");
builder.Services.Configure<Microsoft.AspNetCore.DataProtection.KeyManagement.KeyManagementOptions>(options => options.XmlRepository = new InMemoryXmlRepository());
// With nothing written anywhere, "keys may be persisted unencrypted" no longer applies.
builder.Logging.AddFilter("Microsoft.AspNetCore.DataProtection.KeyManagement.XmlKeyManager", LogLevel.Error);
builder.Services.AddAuthentication(SprawlSchemes.Selector)
    .AddPolicyScheme(SprawlSchemes.Selector, null, options =>
        // The listening port decides the scheme: cookies are ignored on the device port, bearer tokens everywhere else.
        // The share port takes no sign-in at all: its scheme authenticates no one, so cookies and tokens there count for nothing.
        options.ForwardDefaultSelector = context => context.RequestServices.GetRequiredService<Listeners>() is var listeners
            && listeners.IsShare(context) ? SprawlSchemes.Anonymous : listeners.IsDevice(context) ? SprawlSchemes.Device : SprawlSchemes.Cookie)
    .AddCookie(SprawlSchemes.Cookie, options =>
    {
        options.Cookie.Name = "__Host-sprawl";
        options.Cookie.HttpOnly = true;
        options.Cookie.SecurePolicy = CookieSecurePolicy.Always;
        options.Cookie.SameSite = SameSiteMode.Strict;
        options.Cookie.Path = "/";
        options.ExpireTimeSpan = TimeSpan.FromHours(authSettings.SessionHours);
        options.SlidingExpiration = true;
        options.Events = new CookieAuthenticationEvents
        {
            OnRedirectToLogin = context => { context.Response.StatusCode = StatusCodes.Status401Unauthorized; return Task.CompletedTask; },
            OnRedirectToAccessDenied = context => { context.Response.StatusCode = StatusCodes.Status403Forbidden; return Task.CompletedTask; },
            OnValidatePrincipal = context =>
            {
                // Sliding sessions still end a fixed number of days after sign-in.
                var authTime = context.Principal?.FindFirst(SprawlClaims.AuthTime)?.Value;
                var clock = context.HttpContext.RequestServices.GetRequiredService<TimeProvider>();
                if (!long.TryParse(authTime, out var seconds) ||
                    DateTimeOffset.FromUnixTimeSeconds(seconds).AddDays(authSettings.SessionAbsoluteDays) < clock.GetUtcNow())
                    context.RejectPrincipal();
                return Task.CompletedTask;
            }
        };
    })
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, DeviceTokenHandler>(SprawlSchemes.Device, _ => { })
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, AnonymousHandler>(SprawlSchemes.Anonymous, _ => { });

builder.Services.AddAuthorizationBuilder()
    .AddPolicy(SprawlClaims.ApiPolicy, policy => policy.RequireAuthenticatedUser().RequireClaim(SprawlClaims.Actor, ActorKinds.Owner, ActorKinds.Mcp))
    .AddPolicy(SprawlClaims.OwnerPolicy, policy => policy.RequireAuthenticatedUser().RequireClaim(SprawlClaims.Actor, ActorKinds.Owner));

builder.Services.Configure<ForwardedHeadersOptions>(options =>
{
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    options.ForwardLimit = 1;
    options.KnownProxies.Clear();
    options.KnownIPNetworks.Clear();
    options.KnownProxies.Add(IPAddress.Loopback);
    options.KnownProxies.Add(IPAddress.IPv6Loopback);
    foreach (var proxy in apiSettings.TrustedProxies) options.KnownProxies.Add(IPAddress.Parse(proxy));
});
builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = 1024 * 1024);
// Share links are public: each client address gets a fixed budget of reads per minute.
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.AddPolicy(Shares.RateLimit, context => System.Threading.RateLimiting.RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        _ => new System.Threading.RateLimiting.FixedWindowRateLimiterOptions { PermitLimit = apiSettings.ShareRequestsPerMinute, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 }));
});

var app = builder.Build();
await app.Services.GetRequiredService<Database>().MigrateAsync();

var requireHttps = !app.Environment.IsDevelopment() && !app.Environment.IsEnvironment("Testing");
app.UseForwardedHeaders();
app.Use(async (context, next) =>
{
    var headers = context.Response.Headers;
    headers.XContentTypeOptions = "nosniff";
    headers["Referrer-Policy"] = "no-referrer";
    // Share pages may be framed only by the origins the owner listed (Api:ShareEmbedOrigins); everything else, never.
    var embeddable = apiSettings.ShareEmbedOrigins.Length > 0 && context.Request.Path.StartsWithSegments("/s");
    if (!embeddable) headers.XFrameOptions = "DENY";
    if (context.Request.Path.StartsWithSegments("/api")) headers.CacheControl = "no-store";
    else headers.ContentSecurityPolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; " +
        $"connect-src 'self'; frame-ancestors {(embeddable ? string.Join(' ', apiSettings.ShareEmbedOrigins) : "'none'")}; base-uri 'none'; form-action 'self'";
    var listeners = context.RequestServices.GetRequiredService<Listeners>();
    if (requireHttps && !context.Request.IsHttps && !listeners.IsDevice(context) && !context.Request.Path.StartsWithSegments("/health"))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        await context.Response.WriteAsJsonAsync(new { status = 403, code = ErrorCodes.Forbidden, detail = "HTTPS is required." });
        return;
    }
    var path = context.Request.Path;
    var shared = path.StartsWithSegments("/s") || path.StartsWithSegments("/api/v1/shared");
    if (shared || listeners.IsShare(context)) headers["X-Robots-Tag"] = Shares.NoIndex;
    // The share port is the public one: it answers only reads of the share page, its assets and the shared-canvas API.
    var reached = HttpMethods.IsPost(context.Request.Method) && path.StartsWithSegments("/api/v1/shared") && path.Value!.EndsWith("/reached", StringComparison.Ordinal);
    if (listeners.IsShare(context) && !reached && (!(HttpMethods.IsGet(context.Request.Method) || HttpMethods.IsHead(context.Request.Method))
        || !(shared || path.StartsWithSegments("/assets"))))
    {
        context.Response.StatusCode = StatusCodes.Status404NotFound;
        return;
    }
    await next(context);
});
app.UseMiddleware<ProblemMiddleware>();
app.UseMiddleware<RequestSafetyMiddleware>();
app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();

app.MapGet("/health/live", () => Results.Ok(new { status = "Healthy" })).AllowAnonymous();
app.MapGet("/health/ready", async (Database database, CancellationToken ct) =>
{
    try
    {
        await using var connection = await database.OpenAsync(ct);
        await using var command = connection.Command(null, "SELECT count(*) FROM schema_migrations");
        await command.ExecuteScalarAsync(ct);
        return Results.Ok(new { status = "Ready" });
    }
    catch (Exception error) when (error is not OperationCanceledException)
    {
        return Results.Json(new { status = "NotReady" }, statusCode: StatusCodes.Status503ServiceUnavailable);
    }
}).AllowAnonymous();

app.MapSessions(app.Environment);
app.MapCanvases();
app.MapWidgets();
app.MapShares();
app.MapLive();
app.MapOEmbed();
app.MapFallback("/api/{**path}", () => Results.Problem(statusCode: 404, detail: "No such API route.",
    extensions: new Dictionary<string, object?> { ["code"] = ErrorCodes.NotFound })).AllowAnonymous();

// The built SPA (copied into wwwroot by scripts/build-local.ps1 and the Dockerfile). Absent until M2.
if (File.Exists(Path.Combine(app.Environment.WebRootPath ?? Path.Combine(app.Environment.ContentRootPath, "wwwroot"), "index.html")))
{
    // Hashed assets are immutable; the shell must revalidate so a new release is picked up.
    var spaFiles = new StaticFileOptions
    {
        OnPrepareResponse = context =>
            context.Context.Response.Headers.CacheControl = context.File.Name.Equals("index.html", StringComparison.OrdinalIgnoreCase)
                ? "no-cache" : "public, max-age=31536000, immutable"
    };
    app.UseDefaultFiles();
    app.UseStaticFiles(spaFiles);
    // A share link's page carries its own title and preview image, for chat apps and social cards that unfurl it.
    // Read per request (it is small): the shell always names the assets that are actually there.
    var shellPath = Path.Combine(app.Environment.WebRootPath ?? Path.Combine(app.Environment.ContentRootPath, "wwwroot"), "index.html");
    app.MapGet("/s/{token}", async (string token, ShareStore shares, IOptions<ApiOptions> options, HttpContext context, CancellationToken ct) =>
    {
        context.Response.Headers.CacheControl = "no-cache";
        var shell = await File.ReadAllTextAsync(shellPath, ct);
        return Results.Content(await Shares.SharePage(shell, token, shares, options.Value, ct), "text/html; charset=utf-8");
    }).AllowAnonymous().RequireRateLimiting(Shares.RateLimit);
    app.MapFallbackToFile("index.html", spaFiles).AllowAnonymous();
}

app.Run();

static void ValidateSecurityConfiguration(ApiOptions api, AuthOptions auth, IHostEnvironment environment)
{
    if (auth.DevAutoSignIn && !environment.IsDevelopment())
        throw new InvalidOperationException("Auth:DevAutoSignIn is allowed only in the Development environment.");
    if (api.SeedSample && !environment.IsDevelopment() && !environment.IsEnvironment("Testing"))
        throw new InvalidOperationException("Api:SeedSample is allowed only in Development.");
    // Checked everywhere, Development too: each origin is written into a CSP header verbatim.
    foreach (var embedOrigin in api.ShareEmbedOrigins)
        if (!Uri.TryCreate(embedOrigin, UriKind.Absolute, out var embed) || embed.Scheme != Uri.UriSchemeHttps || embed.AbsolutePath != "/"
            || embed.Query.Length > 0 || embed.UserInfo.Length > 0 || !embedOrigin.All(c => char.IsAsciiLetterOrDigit(c) || c is ':' or '/' or '.' or '-'))
            throw new InvalidOperationException($"Api:ShareEmbedOrigins must list https origins; '{embedOrigin}' is not one.");
    if (environment.IsDevelopment() || environment.IsEnvironment("Testing")) return;
    if (string.IsNullOrWhiteSpace(auth.CredentialFile)) throw new InvalidOperationException("Auth:CredentialFile is required outside Development.");
    if (string.IsNullOrWhiteSpace(auth.TotpFile)) throw new InvalidOperationException("Auth:TotpFile is required outside Development.");
    if (!Uri.TryCreate(api.PublicOrigin, UriKind.Absolute, out var origin) || origin.Scheme != Uri.UriSchemeHttps || origin.AbsolutePath != "/")
        throw new InvalidOperationException("Api:PublicOrigin must be an https origin outside Development.");
    if (!string.IsNullOrWhiteSpace(api.ShareOrigin) && (!Uri.TryCreate(api.ShareOrigin, UriKind.Absolute, out var share) || share.Scheme != Uri.UriSchemeHttps
        || share.AbsolutePath != "/" || share.Query.Length > 0 || share.UserInfo.Length > 0))
        throw new InvalidOperationException("Api:ShareOrigin must be an https origin outside Development.");
    if (api.SharePort > 0 && (api.SharePort == api.DevicePort))
        throw new InvalidOperationException("Api:SharePort must differ from Api:DevicePort.");
    foreach (var proxy in api.TrustedProxies)
        if (!IPAddress.TryParse(proxy, out _)) throw new InvalidOperationException("Api:TrustedProxies must be IP addresses.");
}

public partial class Program;

/// <summary>Data Protection key storage that never leaves process memory.</summary>
internal sealed class InMemoryXmlRepository : Microsoft.AspNetCore.DataProtection.Repositories.IXmlRepository
{
    private readonly List<System.Xml.Linq.XElement> elements = [];
    private readonly Lock gate = new();
    public IReadOnlyCollection<System.Xml.Linq.XElement> GetAllElements() { lock (gate) return [.. elements.Select(e => new System.Xml.Linq.XElement(e))]; }
    public void StoreElement(System.Xml.Linq.XElement element, string friendlyName) { lock (gate) elements.Add(new System.Xml.Linq.XElement(element)); }
}
