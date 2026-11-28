import React from 'react';

// Real brand icons (LobeHub icon set) served from /provider-icons.
// "mono" icons are black glyphs, inverted to white for dark tiles.
function BrandIcon({ file, mono = false, bg, className = "w-10 h-10", variant = "full", pad = "p-2" }) {
  const img = (
    <img
      src={`/provider-icons/${file}.svg`}
      alt=""
      draggable={false}
      className="w-full h-full object-contain"
      style={mono ? { filter: 'invert(1)' } : undefined}
    />
  );
  if (variant === "symbol") return img;
  return (
    <div className={`rounded-2xl flex items-center justify-center ${pad} border border-white/10 shrink-0 ${bg} ${className}`}>
      {img}
    </div>
  );
}

export const GeminiLogo = (p) => <BrandIcon file="gemini-color" bg="bg-[#0c1020]" {...p} />;
export const AntigravityLogo = (p) => <BrandIcon file="antigravity-color" bg="bg-white" {...p} />;
export const ClaudeLogo = (p) => <BrandIcon file="claude-color" bg="bg-[#1e1514]" {...p} />;
export const OpenAILogo = (p) => <BrandIcon file="openai" mono bg="bg-[#10a37f]" {...p} />;
export const CursorLogo = (p) => <BrandIcon file="cursor" mono bg="bg-black" {...p} />;
export const GrokLogo = (p) => <BrandIcon file="grok" mono bg="bg-black" {...p} />;
export const KimiLogo = (p) => <BrandIcon file="kimi-color" bg="bg-[#0b1220]" {...p} />;
export const CopilotBrandLogo = (p) => <BrandIcon file="githubcopilot" mono bg="bg-gradient-to-br from-[#6e40c9] to-[#8957e5]" {...p} />;
export const CommandCodeLogo = (p) => <BrandIcon file="cohere-color" bg="bg-[#1a1715]" {...p} />;
export const OllamaLogo = (p) => <BrandIcon file="ollama" mono bg="bg-black" {...p} />;
export const DeepSeekLogo = (p) => <BrandIcon file="deepseek-color" bg="bg-[#0b1c36]" {...p} />;
export const MistralLogo = (p) => <BrandIcon file="mistral-color" bg="bg-[#1f1208]" {...p} />;
export const OpenRouterLogo = (p) => <BrandIcon file="openrouter" mono bg="bg-indigo-950/60" {...p} />;

// 8. Droid (Factory / Factory.ai Official Cybernetic Droid)
export function DroidLogo({ className = "w-10 h-10", variant = "full" }) {
  const svg = (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className="w-full h-full">
      <defs>
        <linearGradient id="droid-visor-grad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#FBBF24" />
        </linearGradient>
      </defs>
      {/* Robot Head Frame */}
      <rect x="3.5" y="6" width="17" height="13.5" rx="3.5" fill="#18181B" stroke="#F59E0B" strokeWidth="1.8" />
      {/* Visor Screen */}
      <rect x="6.5" y="9.5" width="11" height="3.2" rx="1.6" fill="url(#droid-visor-grad)" />
      {/* Top Antenna */}
      <path d="M12 2V6" stroke="#F59E0B" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="12" cy="2" r="1.5" fill="#F59E0B" />
      {/* Cheeks / Sensor Ports */}
      <circle cx="7" cy="15.5" r="1.1" fill="#71717A" />
      <circle cx="17" cy="15.5" r="1.1" fill="#71717A" />
    </svg>
  );
  if (variant === "symbol") return svg;
  return (
    <div className={`rounded-2xl bg-[#14120e] flex items-center justify-center p-2 border border-amber-500/40 shadow-[0_0_15px_rgba(245,158,11,0.2)] shrink-0 ${className}`}>
      {svg}
    </div>
  );
}

// Universal Logo Resolver Helper
export function getProviderLogo(providerId, className = "w-10 h-10", variant = "full") {
  const id = String(providerId || '').toLowerCase();
  
  if (id === 'antigravity') {
    return <AntigravityLogo className={className} variant={variant} />;
  }
  if (id === 'gemini' || id === 'google') {
    return <GeminiLogo className={className} variant={variant} />;
  }
  if (id === 'claude' || id === 'anthropic') {
    return <ClaudeLogo className={className} variant={variant} />;
  }
  if (id === 'openai' || id === 'codex' || id === 'chatgpt') {
    return <OpenAILogo className={className} variant={variant} />;
  }
  if (id === 'cursor') {
    return <CursorLogo className={className} variant={variant} />;
  }
  if (id === 'grok' || id === 'xai') {
    return <GrokLogo className={className} variant={variant} />;
  }
  if (id === 'kimi' || id === 'moonshot') {
    return <KimiLogo className={className} variant={variant} />;
  }
  if (id === 'droid' || id === 'factory') {
    return <DroidLogo className={className} variant={variant} />;
  }
  if (id === 'copilot' || id === 'github') {
    return <CopilotBrandLogo className={className} variant={variant} />;
  }
  if (id === 'commandcode' || id === 'cohere' || id === 'command') {
    return <CommandCodeLogo className={className} variant={variant} />;
  }
  if (id === 'ollama') {
    return <OllamaLogo className={className} variant={variant} />;
  }
  if (id === 'deepseek') {
    return <DeepSeekLogo className={className} variant={variant} />;
  }
  if (id === 'mistral') {
    return <MistralLogo className={className} variant={variant} />;
  }
  if (id === 'openrouter') {
    return <OpenRouterLogo className={className} variant={variant} />;
  }

  // Fallback to Gemini Star
  return <GeminiLogo className={className} variant={variant} />;
}
