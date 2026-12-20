import React, { useState, useEffect } from 'react';
import { signInWithEmailAndPassword, setPersistence, browserLocalPersistence, browserSessionPersistence, signOut } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { Capacitor } from '@capacitor/core';
import { auth, db } from '../../lib/firebase';
import { ForgotPasswordModal } from './ForgotPasswordModal';
import { Eye, EyeOff, Mail, Lock, AlertCircle, ShieldCheck } from 'lucide-react';
import { useNetwork } from '../../context/NetworkContext';
import { resolveLoginIdentifier } from '../../lib/resellerRegistrationService';
import { recordLoginHistory } from '../../lib/deviceSecurity';
import resellbdLogo from '../../assets/images/logo.png';

interface LoginFormProps {
  onSwitchToRegister: () => void;
  onLoginSuccess: () => void;
}

export const LoginForm: React.FC<LoginFormProps> = ({ onSwitchToRegister, onLoginSuccess }) => {
  const { isOnline } = useNetwork();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [securityNotice, setSecurityNotice] = useState('');
  const [isForgotPasswordOpen, setIsForgotPasswordOpen] = useState(false);

  // Check network state & remote forced logout message
  useEffect(() => {
    try {
      const logoutReason = sessionStorage.getItem('sky_logout_reason');
      if (logoutReason) {
        setSecurityNotice(logoutReason);
        sessionStorage.removeItem('sky_logout_reason');
      }
    } catch (_) {}

    if (!isOnline) {
      setError('You are offline. Please connect to the internet to sign in.');
    } else {
      setError('');
    }
  }, [isOnline]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOnline) {
      setError('You are offline. An active internet connection is required to sign in.');
      return;
    }

    if (!identifier.trim() || !password) {
      setError('Please enter your email/Reseller ID and password.');
      return;
    }

    setLoading(true);
    setError('');
    setSecurityNotice('');

    try {
      console.log('[AuthDebug] Starting login attempt for identifier:', identifier.trim());
      // Set Auth persistence safely
      try {
        await setPersistence(auth, rememberMe ? browserLocalPersistence : browserSessionPersistence);
      } catch (pErr) {
        console.warn('Firebase Auth persistence warning (continuing login):', pErr);
      }

      const rawInput = identifier.trim();
      let targetEmail = rawInput.toLowerCase();

      // Resolve non-email identifiers (Reseller ID or Bangladesh mobile number) via server route
      if (!rawInput.includes('@')) {
        try {
          const resolvedEmail = await resolveLoginIdentifier(rawInput);
          targetEmail = resolvedEmail.toLowerCase().trim();
        } catch (resErr: any) {
          if (resErr?.code === 'rate_limited') {
            const mins = Math.max(1, Math.ceil(Number(resErr?.retryAfterSeconds || 900) / 60));
            setError(`Too many attempts. Try again in ${mins} minutes.`);
          } else if (resErr?.code === 'network_error') {
            setError('Could not reach the server. Check your connection and try again.');
          } else {
            setError('Invalid ID or password.');
          }
          setLoading(false);
          return;
        }
      }

      const signInPromise = signInWithEmailAndPassword(auth, targetEmail, password);
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), 15000)
      );

      const userCredential = await Promise.race([signInPromise, timeoutPromise]);

      // Verify role for native mobile platform restriction
      if (userCredential && userCredential.user) {
        try {
          const userDocRef = doc(db, 'users', userCredential.user.uid);
          const userDocSnap = await getDoc(userDocRef);
          if (userDocSnap.exists()) {
            const userData = userDocSnap.data();

            // Mobile APK Platform restriction: only allow resellers
            if (Capacitor.isNativePlatform()) {
              if (userData.role !== 'reseller') {
                await signOut(auth);
                const platformErr = new Error(
                  'This mobile app is strictly for resellers. Admins must log in through the web panel.'
                ) as Error & { isPlatformError?: boolean };
                platformErr.isPlatformError = true;
                throw platformErr;
              }
            }
          }
        } catch (roleErr: any) {
          if (roleErr?.isPlatformError) {
            throw roleErr;
          }
          console.warn('Could not verify role in Firestore:', roleErr);
        }

        // Record device login security monitoring on server before completing login
        try {
          console.log('[AuthDebug] Auth sign-in successful. Updating device record on server FIRST...');
          const { isNewDevice, sessionId } = await recordLoginHistory(userCredential.user.uid);
          console.log('[AuthDebug] Device record updated as active on server with sessionId:', sessionId);
          if (isNewDevice) {
            setSecurityNotice('New device login detected. A security entry has been logged.');
          }
        } catch (devErr) {
          console.warn('[AuthDebug] Could not record device login:', devErr);
        }
      }

      console.log('[AuthDebug] Login complete. Invoking onLoginSuccess()...');
      onLoginSuccess();
    } catch (err: any) {
      console.warn('[AuthDebug] Login attempt failed:', err?.code || err?.message, err);
      let msg = 'Invalid ID or password.';
      if (err?.isPlatformError && err?.message) {
        msg = err.message;
      } else if (err?.message === 'timeout' || err?.code === 'auth/network-request-failed') {
        msg = 'Could not reach the server. Check your connection and try again.';
      } else if (err?.code === 'auth/too-many-requests') {
        msg = 'Too many attempts. Try again in 15 minutes.';
      }
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative min-h-[100dvh] w-full bg-gradient-to-b from-[#050B1A] via-[#071026] to-[#0B1630] flex flex-col justify-between items-center px-6 py-10 sm:py-14 overflow-x-hidden selection:bg-cyan-500/30 selection:text-white">
      {/* Fluid Background Blobs matching Splash Screen */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute -top-16 -left-16 w-[360px] h-[360px] sm:w-[500px] sm:h-[500px] bg-[#04203F]/60 rounded-full blur-[70px] sm:blur-[90px] will-change-transform animate-blob-morph-1 mix-blend-screen" />
        <div className="absolute top-1/3 -right-24 w-[340px] h-[340px] sm:w-[460px] sm:h-[460px] bg-[#0E9AA7]/35 rounded-full blur-[65px] sm:blur-[85px] will-change-transform animate-blob-morph-2 mix-blend-screen" />
        <div className="absolute -bottom-20 left-1/5 w-[320px] h-[320px] sm:w-[440px] sm:h-[440px] bg-[#3DD055]/25 rounded-full blur-[70px] sm:blur-[90px] will-change-transform animate-blob-morph-3 mix-blend-screen" />
        <div className="absolute top-1/4 left-1/3 w-[260px] h-[260px] sm:w-[360px] sm:h-[360px] bg-[#0E9AA7]/20 rounded-full blur-[60px] will-change-transform animate-blob-morph-4 mix-blend-screen" />
        <div className="absolute inset-0 opacity-[0.035] pointer-events-none bg-[radial-gradient(#ffffff_1px,transparent_1.5px)] [background-size:16px_16px]" />
      </div>

      {/* Main Container - Centered and mobile-optimized */}
      <div className="relative z-10 w-full max-w-sm sm:max-w-md my-auto flex flex-col">
        {/* Branding Section (top) */}
        <div className="flex flex-col items-center text-center mb-8">
          {/* App Logo Displayed Prominently in Glass Card */}
          <div className="relative mb-6 group">
            {/* Soft Brand Outer Glow (Teal & Green) */}
            <div className="absolute -inset-2 bg-gradient-to-r from-[#0E9AA7]/35 via-[#3DD055]/25 to-[#04203F]/45 rounded-[36px] blur-xl opacity-80 pointer-events-none" />
            <div 
              className="relative w-24 h-24 sm:w-28 sm:h-28 rounded-[28px] overflow-hidden border border-white/22 bg-white/[0.09] backdrop-blur-[24px] saturate-[150%] p-5 shadow-[0_20px_50px_-10px_rgba(14,154,167,0.3),0_0_25px_rgba(61,208,85,0.15)] flex items-center justify-center glass-card-fallback"
              style={{
                WebkitBackdropFilter: 'blur(24px) saturate(150%)',
              }}
            >
              {/* Diagonal Light-Reflection Highlight */}
              <div className="absolute inset-0 pointer-events-none overflow-hidden">
                <div className="absolute -inset-[100%] bg-gradient-to-tr from-transparent via-white/[0.18] to-transparent animate-shimmer-sweep pointer-events-none" />
              </div>

              <img
                src={resellbdLogo || '/resellbd-logo.png'}
                alt="ReSellBD Logo"
                className="w-full h-full object-contain drop-shadow-[0_4px_12px_rgba(0,0,0,0.35)]"
                onError={(e) => {
                  const target = e.currentTarget;
                  if (target.src !== window.location.origin + '/resellbd-logo.png') {
                    target.src = '/resellbd-logo.png';
                  }
                }}
              />
            </div>
          </div>

          {/* Headline & Subtext */}
          <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Log In to ReSellBD
          </h1>
          <p className="text-sm text-slate-400 mt-2 font-normal">
            Manage your reseller business
          </p>
        </div>

        {/* Login Form */}
        <form onSubmit={handleLogin} className="space-y-4">
          {/* Error Message Notification */}
          {error && (
            <div className="bg-rose-500/15 border border-rose-500/30 text-rose-200 p-3.5 rounded-2xl text-xs sm:text-sm backdrop-blur-md flex items-start gap-3 animate-in fade-in duration-200">
              <AlertCircle className="w-5 h-5 shrink-0 text-rose-400 mt-0.5" />
              <span className="leading-relaxed flex-1">{error}</span>
            </div>
          )}

          {/* Security Notice Notification */}
          {securityNotice && (
            <div className="bg-amber-500/15 border border-amber-500/30 text-amber-200 p-3.5 rounded-2xl text-xs sm:text-sm backdrop-blur-md flex items-start gap-3 animate-in fade-in duration-200">
              <ShieldCheck className="w-5 h-5 shrink-0 text-amber-400 mt-0.5" />
              <span className="leading-relaxed flex-1">{securityNotice}</span>
            </div>
          )}

          {/* Email or Reseller ID Form Field */}
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300 ml-3">
              Email or Reseller ID
            </label>
            <div className="relative flex items-center h-[52px] rounded-full bg-white/[0.06] hover:bg-white/[0.09] focus-within:bg-white/[0.09] border border-white/10 hover:border-white/20 focus-within:border-cyan-400/60 focus-within:ring-2 focus-within:ring-cyan-400/20 backdrop-blur-md transition-all duration-200">
              <div className="pl-4 pr-1 text-slate-400 pointer-events-none flex items-center">
                <Mail className="w-5 h-5" />
              </div>
              <input
                type="text"
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="e.g. RSB-000001 or email@example.com"
                className="w-full h-full bg-transparent text-white placeholder-slate-400 text-sm sm:text-base pl-2.5 pr-5 outline-none font-normal"
              />
            </div>
          </div>

          {/* Password Form Field */}
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-slate-300 ml-3">
              Password
            </label>
            <div className="relative flex items-center h-[52px] rounded-full bg-white/[0.06] hover:bg-white/[0.09] focus-within:bg-white/[0.09] border border-white/10 hover:border-white/20 focus-within:border-cyan-400/60 focus-within:ring-2 focus-within:ring-cyan-400/20 backdrop-blur-md transition-all duration-200">
              <div className="pl-4 pr-1 text-slate-400 pointer-events-none flex items-center">
                <Lock className="w-5 h-5" />
              </div>
              <input
                type={showPassword ? 'text' : 'password'}
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                className="w-full h-full bg-transparent text-white placeholder-slate-400 text-sm sm:text-base pl-2.5 pr-2 outline-none font-normal"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="pr-4 pl-2 text-slate-400 hover:text-white transition-colors focus:outline-none flex items-center cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>
            </div>
          </div>

          {/* Row below password field: Remember me + Forgot Password? */}
          <div className="flex items-center justify-between px-2 pt-1 pb-1">
            <label className="flex items-center gap-2.5 cursor-pointer select-none group">
              <input
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="w-4 h-4 rounded border-white/20 bg-white/10 text-cyan-500 focus:ring-cyan-500/40 focus:ring-offset-0 transition cursor-pointer"
              />
              <span className="text-xs sm:text-sm text-slate-300 group-hover:text-white transition-colors">
                Remember me
              </span>
            </label>

            <button
              type="button"
              onClick={() => setIsForgotPasswordOpen(true)}
              className="text-xs sm:text-sm text-slate-300 hover:text-cyan-400 transition-colors font-medium cursor-pointer"
            >
              Forgot Password?
            </button>
          </div>

          {/* Login Button */}
          <div className="pt-2">
            <button
              type="submit"
              disabled={loading || !isOnline}
              className="w-full h-[52px] rounded-full bg-gradient-to-b from-white/25 via-white/15 to-white/10 hover:from-white/30 hover:to-white/20 active:scale-[0.99] border border-white/25 text-white font-semibold text-base shadow-[0_8px_30px_rgba(0,0,0,0.5)] backdrop-blur-md transition-all duration-200 flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {loading ? (
                <div className="flex items-center gap-2">
                  <svg className="animate-spin h-5 w-5 text-white" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
                  </svg>
                  <span>Logging In...</span>
                </div>
              ) : !isOnline ? (
                <span>Offline - Connection Required</span>
              ) : (
                <span>Login</span>
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Bottom Section: Don't have an account? Create an account */}
      <div className="relative z-10 text-center pt-8 text-xs sm:text-sm text-slate-400">
        <span>Don't have an account? </span>
        <button
          type="button"
          onClick={onSwitchToRegister}
          className="text-cyan-400 hover:text-cyan-300 font-semibold transition-colors hover:underline ml-1 cursor-pointer"
        >
          Create an account
        </button>
      </div>

      {/* Forgot Password Modal */}
      <ForgotPasswordModal
        isOpen={isForgotPasswordOpen}
        onClose={() => setIsForgotPasswordOpen(false)}
      />
    </div>
  );
};
