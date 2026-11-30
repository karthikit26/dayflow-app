import React, { useState } from 'react';
import { ArrowLeft, ArrowRight, KeyRound, Lock, Mail, ShieldCheck } from 'lucide-react';
import type { AuthMode } from '../types';

interface SignInViewProps {
  loading: boolean;
  error: string | null;
  needsSetup: boolean;
  companyName: string;
  authMode: AuthMode;
  onSetupWorkspace: (payload: {
    name: string;
    email: string;
    password: string;
    companyName: string;
  }) => Promise<void>;
  onEmailSignIn: (payload: {
    email: string;
    password?: string;
  }) => Promise<'authenticated' | 'password_required' | 'set_password_required' | 'error'>;
}

export const SignInView: React.FC<SignInViewProps> = ({
  loading,
  error,
  needsSetup,
  companyName,
  authMode,
  onSetupWorkspace,
  onEmailSignIn,
}) => {
  // Initial workspace setup fields
  const [setupCompany, setSetupCompany] = useState(companyName || 'DayFlow');
  const [setupName, setSetupName] = useState('');
  const [setupEmail, setSetupEmail] = useState('');
  const [setupPassword, setSetupPassword] = useState('');

  // Regular email sign-in fields
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [step, setStep] = useState<'email' | 'password_required' | 'set_password_required'>('email');
  const [localError, setLocalError] = useState<string | null>(null);

  const visibleError = localError || error;

  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (setupPassword.length < 6) {
      setLocalError('Choose an admin password with at least 6 characters.');
      return;
    }
    await onSetupWorkspace({
      companyName: setupCompany.trim() || 'DayFlow',
      name: setupName.trim(),
      email: setupEmail.trim().toLowerCase(),
      password: setupPassword,
    });
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setLocalError('Enter your registered work email address.');
      return;
    }

    if (step === 'set_password_required' && password.length < 6) {
      setLocalError('Password must be at least 6 characters.');
      return;
    }

    const outcome = await onEmailSignIn({
      email: cleanEmail,
      password: step === 'email' ? undefined : password,
    });

    if (outcome === 'password_required' || outcome === 'set_password_required') {
      setStep(outcome);
      setPassword('');
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center px-4 py-12">
      <div className="mx-auto w-full max-w-md">
        <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
          {/* Brand Header */}
          <div className="flex items-center gap-3.5">
            <img
              src="/assets/aistudio/Glowing_Sunrise_Waves_with_Checkmark_36f8e522.png"
              alt="DayFlow"
              className="h-11 w-11 shrink-0 rounded-xl object-cover shadow-xs"
            />
            <div className="min-w-0">
              <h1 className="font-display text-xl font-bold tracking-tight text-slate-900 truncate">
                {needsSetup ? 'Initialize DayFlow' : companyName || 'DayFlow'}
              </h1>
              <p className="text-xs text-slate-500">
                Daily Work Ledger &amp; Sprint Visibility
              </p>
            </div>
          </div>

          {visibleError && (
            <div
              role="alert"
              className="mt-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs leading-relaxed text-red-800"
            >
              {visibleError}
            </div>
          )}

          {needsSetup ? (
            <form onSubmit={handleSetupSubmit} className="mt-6 space-y-4">
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs text-slate-700 leading-relaxed">
                Create the initial <strong>Super Admin</strong> workspace account. Once initialized, team members added by you can sign in directly with their email address.
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Workspace / Company Name
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  value={setupCompany}
                  onChange={(e) => setSetupCompany(e.target.value)}
                  placeholder="Acme Engineering"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Your Full Name
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  value={setupName}
                  onChange={(e) => setSetupName(e.target.value)}
                  placeholder="Alex Rivera"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Super Admin Work Email
                </label>
                <input
                  type="email"
                  required
                  value={setupEmail}
                  onChange={(e) => setSetupEmail(e.target.value)}
                  placeholder="you@company.com"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Admin Password (min 6 characters)
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={setupPassword}
                  onChange={(e) => setSetupPassword(e.target.value)}
                  placeholder="Create a secure password"
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-800 disabled:opacity-60"
              >
                <ShieldCheck className="h-4 w-4" />
                <span>{loading ? 'Creating Workspace...' : 'Create Workspace & Sign In'}</span>
              </button>
            </form>
          ) : (
            <form onSubmit={handleEmailSubmit} className="mt-6 space-y-4">
              {step === 'email' ? (
                <>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    {authMode === 'password_required'
                      ? 'Sign in with your registered email address and password.'
                      : 'Enter your registered work email address to enter your workspace.'}
                  </p>

                  <div>
                    <label
                      htmlFor="dayflow-signin-email"
                      className="block text-xs font-medium text-slate-700"
                    >
                      Work Email Address
                    </label>
                    <div className="relative mt-1.5">
                      <Mail className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                      <input
                        id="dayflow-signin-email"
                        type="email"
                        required
                        autoFocus
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="name@company.com"
                        className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-800 disabled:opacity-60"
                  >
                    <span>{loading ? 'Signing in...' : 'Continue to Workspace'}</span>
                    <ArrowRight className="h-4 w-4" />
                  </button>
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
                    <span className="font-mono font-medium text-slate-800 truncate">
                      {email}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setStep('email');
                        setPassword('');
                        setLocalError(null);
                      }}
                      className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline shrink-0 ml-2"
                    >
                      <ArrowLeft className="h-3 w-3" />
                      <span>Change</span>
                    </button>
                  </div>

                  <div>
                    <label
                      htmlFor="dayflow-signin-password"
                      className="block text-xs font-medium text-slate-700"
                    >
                      {step === 'set_password_required'
                        ? 'Create Account Password (first-time setup)'
                        : 'Account Password'}
                    </label>
                    <div className="relative mt-1.5">
                      <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                      <input
                        id="dayflow-signin-password"
                        type="password"
                        required
                        autoFocus
                        minLength={step === 'set_password_required' ? 6 : 1}
                        autoComplete={
                          step === 'set_password_required'
                            ? 'new-password'
                            : 'current-password'
                        }
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={
                          step === 'set_password_required'
                            ? 'Minimum 6 characters'
                            : 'Enter your password'
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-800 disabled:opacity-60"
                  >
                    <Lock className="h-4 w-4" />
                    <span>
                      {loading
                        ? 'Verifying...'
                        : step === 'set_password_required'
                        ? 'Set Password & Sign In'
                        : 'Sign In'}
                    </span>
                  </button>
                </>
              )}

              <div className="border-t border-slate-100 pt-4 text-xs text-slate-500 leading-relaxed">
                Your session stays signed in on this browser until you click{' '}
                <strong className="font-medium text-slate-700">Sign Out</strong> or clear site cookies.
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
